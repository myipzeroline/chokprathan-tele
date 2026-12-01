import crypto from 'node:crypto';
import { buildDynamicKhqr, validateTemplate } from './khqr.js';
import { normalizeAmount, normalizeCurrency } from './parser.js';
import { candidateAmounts, fromCents, toCents } from './money.js';
import { toDbTime, dbTimeToIso, fromDbTime } from './time.js';

export class IntentError extends Error {
  constructor(statusCode, code, message, data) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.data = data;
  }
}

const ORDER_REF_RE = /^[A-Za-z0-9_.:#/-]{1,100}$/;
const CLOCK_SKEW_SEC = 2; // Telegram's clock vs ours
const ER_DUP_ENTRY = 1062;
const newPublicId = () => crypto.randomBytes(16).toString('base64url');

/**
 * Payment requests ("intents"): each unpaid order gets a UNIQUE amount (enforced by MariaDB) and a
 * one-time KHQR with that amount locked. A bank notification is linked to an order automatically only if
 *   - it came from the trusted ABA bot (checked upstream),
 *   - currency + amount equal exactly one pending request,
 *   - it was paid after the request was created and before it expired (+ grace for slow notifications),
 *   - its Trx. ID was never used before.
 * Anything else is left for review and reported, never guessed.
 */
export class PaymentIntents {
  #timer = null;
  #running = false;
  #again = false;
  #unsubscribe = null;
  #reviewed = new Set();

  constructor({ pool, tables, tzOffsetMinutes, template, settings = {}, publicBaseUrl, bell, txBell, logger, hooks = {} }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.template = template;
    this.merchant = validateTemplate(template);
    this.s = {
      ttlSec: 600, maxTtlSec: 1800, slots: 10, direction: 'down', graceSec: 180,
      maxPendingPerCustomer: 3, maxRenewals: 5, reviewAfterSec: 20, alertAllUnmatched: false, webhook: false,
      ...settings,
    };
    this.baseUrl = String(publicBaseUrl).replace(/\/+$/, '');
    this.bell = bell;
    this.txBell = txBell;
    this.log = logger.child({ mod: 'intents' });
    this.hooks = { onPaid() {}, onReview() {}, ...hooks };
  }

  get merchantName() {
    return this.merchant.merchantName;
  }

  // ---------- lifecycle ----------

  start(intervalMs = 3000) {
    this.#unsubscribe = this.txBell?.subscribe(() => this.kick());
    this.#timer = setInterval(() => this.kick(), intervalMs); // also catches payments stored by another process
    this.kick();
  }

  stop() {
    clearInterval(this.#timer);
    this.#unsubscribe?.();
  }

  kick() {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    (async () => {
      try {
        do {
          this.#again = false;
          await this.runOnce();
        } while (this.#again);
      } catch (err) {
        this.log.error({ err }, 'matcher run failed');
      } finally {
        this.#running = false;
      }
    })();
  }

  async runOnce() {
    await this.expireStale();
    const matched = await this.matchPending();
    await this.reviewUnmatched();
    return matched;
  }

  // ---------- create / read / cancel / renew ----------

  async create(input) {
    const p = this.#validate(input);
    await this.expireStale();
    const existing = await this.#row('order_ref', p.orderRef);
    if (existing) return this.#createExisting(existing, p);

    if (p.customerRef && this.s.maxPendingPerCustomer > 0) {
      const [{ n }] = await this.pool.query(
        `SELECT COUNT(*) AS n FROM ${this.t.intents} WHERE customer_ref = ? AND status = 'pending' AND expires_at > NOW(3)`,
        [p.customerRef],
      );
      if (n >= this.s.maxPendingPerCustomer) {
        throw new IntentError(429, 'too_many_pending', `customer already has ${n} unpaid payment requests`);
      }
    }

    for (const payAmount of candidateAmounts(p.amount, p.currency, this.s)) {
      const created = Date.now();
      const expires = created + p.ttlSec * 1000;
      const { qr, md5 } = buildDynamicKhqr(this.template, { amount: payAmount, currency: p.currency, createdAt: created, expiresAt: expires });
      try {
        await this.pool.query(
          `INSERT INTO ${this.t.intents}
             (public_id, order_ref, customer_ref, currency, amount, pay_amount, status, pending_slot,
              qr_string, qr_md5, return_url, metadata, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?, ?)`,
          [newPublicId(), p.orderRef, p.customerRef, p.currency, p.amount, payAmount, qr, md5,
            p.returnUrl, p.metadata, this.#db(created), this.#db(expires)],
        );
      } catch (err) {
        if (err.errno !== ER_DUP_ENTRY) throw err;
        if (/uq_order_ref/.test(err.message)) return this.#createExisting(await this.#row('order_ref', p.orderRef), p);
        if (/uq_pending_amount/.test(err.message)) continue; // amount taken by another pending order
        throw err;
      }
      const intent = this.toDto(await this.#row('order_ref', p.orderRef));
      this.log.info({ order: p.orderRef, amount: p.amount, payAmount, currency: p.currency }, 'payment request created');
      return { created: true, intent };
    }
    throw new IntentError(503, 'no_free_amount',
      `all ${this.s.slots} unique amounts near ${p.amount} ${p.currency} are in use; try again in a few minutes`);
  }

  async #createExisting(row, p) {
    const dto = this.toDto(row);
    if (row.status === 'paid') return { created: false, intent: dto };
    const sameOrder = row.amount === p.amount && row.currency === p.currency;
    if (dto.status === 'pending' && sameOrder) return { created: false, intent: dto }; // idempotent retry
    // expired, cancelled, or the order total changed -> new amount + new QR for the same order
    return { created: true, intent: await this.#renew(row, p, false) };
  }

  async #renew(row, p, countRenewal) {
    for (const payAmount of candidateAmounts(p.amount, p.currency, this.s)) {
      const created = Date.now();
      const expires = created + p.ttlSec * 1000;
      const { qr, md5 } = buildDynamicKhqr(this.template, { amount: payAmount, currency: p.currency, createdAt: created, expiresAt: expires });
      let res;
      try {
        res = await this.pool.query(
          `UPDATE ${this.t.intents}
              SET currency = ?, amount = ?, pay_amount = ?, status = 'pending', pending_slot = 1,
                  qr_string = ?, qr_md5 = ?, created_at = ?, expires_at = ?, renewals = renewals + ?,
                  customer_ref = COALESCE(?, customer_ref), return_url = COALESCE(?, return_url), metadata = COALESCE(?, metadata)
            WHERE id = ? AND status <> 'paid'`,
          [p.currency, p.amount, payAmount, qr, md5, this.#db(created), this.#db(expires), countRenewal ? 1 : 0,
            p.customerRef ?? null, p.returnUrl ?? null, p.metadata ?? null, row.id],
        );
      } catch (err) {
        if (err.errno === ER_DUP_ENTRY && /uq_pending_amount/.test(err.message)) continue;
        throw err;
      }
      const fresh = this.toDto(await this.#row('id', row.id));
      if (res.affectedRows === 1) {
        this.#notify(row);
        this.log.info({ order: row.order_ref, payAmount }, 'payment request renewed');
      }
      return fresh; // affectedRows 0 = it was paid meanwhile; return that state
    }
    throw new IntentError(503, 'no_free_amount', `all unique amounts near ${p.amount} ${p.currency} are in use; try again shortly`);
  }

  /** Customer-side "get a new QR" for an expired request (from the payment page). */
  async renewPublic(publicId) {
    const row = await this.#row('public_id', publicId);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    const dto = this.toDto(row);
    if (dto.status !== 'expired') throw new IntentError(409, `not_expired`, `payment request is ${dto.status}`, this.toPublic(row));
    if (row.renewals >= this.s.maxRenewals) throw new IntentError(429, 'too_many_renewals', 'please start a new order');
    let ttlSec = Math.round((fromDbTime(row.expires_at, this.tz) - fromDbTime(row.created_at, this.tz)) / 1000);
    if (!(ttlSec >= 60 && ttlSec <= this.s.maxTtlSec)) ttlSec = this.s.ttlSec; // keep the original lifetime when sane
    await this.#renew(row, { amount: row.amount, currency: row.currency, ttlSec }, true);
    return this.toPublic(await this.#row('id', row.id));
  }

  async cancel(orderRef) {
    const res = await this.pool.query(
      `UPDATE ${this.t.intents} SET status = 'cancelled', pending_slot = NULL WHERE order_ref = ? AND status = 'pending'`,
      [orderRef],
    );
    const row = await this.#row('order_ref', orderRef);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    if (row.status === 'paid') throw new IntentError(409, 'already_paid', 'this order is already paid', this.toDto(row));
    if (res.affectedRows) this.#notify(row);
    return this.toDto(row);
  }

  async getByOrderRef(orderRef) {
    return this.toDto(await this.#row('order_ref', orderRef));
  }

  async getRowByPublicId(publicId) {
    return this.#row('public_id', publicId);
  }

  async list({ status = null, afterId = 0, limit = 50, order = 'asc' } = {}) {
    const where = ['id > ?'];
    const params = [afterId];
    if (status === 'pending') where.push(`status = 'pending' AND expires_at > NOW(3)`);
    else if (status === 'expired') where.push(`(status = 'expired' OR (status = 'pending' AND expires_at <= NOW(3)))`);
    else if (status) {
      where.push('status = ?');
      params.push(status);
    }
    params.push(limit);
    const rows = await this.pool.query(
      `SELECT * FROM ${this.t.intents} WHERE ${where.join(' AND ')} ORDER BY id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`,
      params,
    );
    return rows.map((r) => ({ id: r.id, ...this.toDto(r) }));
  }

  async transaction(trxId) {
    if (!trxId) return null;
    const [row] = await this.pool.query(
      `SELECT trx_id, apv, amount, currency, payer_name, payer_account, method, merchant, paid_at, received_at, source
         FROM ${this.t.tx} WHERE trx_id = ?`,
      [trxId],
    );
    if (!row) return null;
    return { ...row, paid_at: dbTimeToIso(row.paid_at, this.tz), received_at: dbTimeToIso(row.received_at, this.tz) };
  }

  // ---------- matching ----------

  async expireStale() {
    const res = await this.pool.query(
      `UPDATE ${this.t.intents} SET status = 'expired', pending_slot = NULL
        WHERE status = 'pending' AND expires_at < NOW(3) - INTERVAL ? SECOND`,
      [this.s.graceSec],
    );
    return res.affectedRows;
  }

  async matchPending() {
    const lookbackSec = this.s.maxTtlSec + this.s.graceSec + 60;
    const pairs = await this.pool.query(
      `SELECT i.id AS intent_id, t.trx_id
         FROM ${this.t.tx} t
         JOIN ${this.t.intents} i
           ON i.pending_slot = 1 AND i.currency = t.currency AND i.pay_amount = t.amount
          AND i.created_at <= t.received_at + INTERVAL ${CLOCK_SKEW_SEC} SECOND
          AND t.received_at <= i.expires_at + INTERVAL ? SECOND
        WHERE t.claimed_at IS NULL AND t.received_at >= NOW(3) - INTERVAL ? SECOND
        ORDER BY t.id`,
      [this.s.graceSec, lookbackSec],
    );
    // Bursts: link several at once. Each link is its own DB transaction with a row lock, so two workers
    // can never give one order two payments or one payment to two orders.
    const byIntent = new Map(); // intent -> its candidate payments, earliest first
    for (const { intent_id: intentId, trx_id: trxId } of pairs) {
      if (!byIntent.has(intentId)) byIntent.set(intentId, []);
      byIntent.get(intentId).push(trxId);
    }
    const matched = [];
    const queue = [...byIntent.entries()];
    const worker = async () => {
      while (queue.length) {
        const [intentId, trxIds] = queue.shift();
        for (const trxId of trxIds) {
          const linked = await this.#link(intentId, trxId, 'auto', ['pending']);
          if (linked) {
            matched.push(linked); // a later duplicate payment stays unlinked -> reported as double payment
            break;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));
    return matched;
  }

  /** Admin: link a specific payment to an order (e.g. after a review alert). */
  async manualMatch(orderRef, trxId, { force = false } = {}) {
    const row = await this.#row('order_ref', orderRef);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    if (row.status === 'paid') throw new IntentError(409, 'already_paid', 'this order is already paid', this.toDto(row));
    const [tx] = await this.pool.query(`SELECT trx_id, amount, currency, claimed_at, claimed_ref FROM ${this.t.tx} WHERE trx_id = ?`, [trxId]);
    if (!tx) throw new IntentError(404, 'transaction_not_found', 'no transaction with this trx_id');
    if (tx.claimed_at) throw new IntentError(409, 'transaction_already_used', `already used by ${tx.claimed_ref}`);
    const fits = tx.currency === row.currency && (tx.amount === row.pay_amount || tx.amount === row.amount);
    if (!fits && !force) {
      throw new IntentError(409, 'amount_mismatch',
        `payment is ${tx.amount} ${tx.currency} but the order expects ${row.pay_amount} ${row.currency}; send force=true to link anyway`);
    }
    const linked = await this.#link(row.id, trxId, 'manual', ['pending', 'expired', 'cancelled']);
    if (!linked) throw new IntentError(409, 'conflict', 'could not link (changed meanwhile), try again');
    return linked.intent;
  }

  async #link(intentId, trxId, by, allowed) {
    const conn = await this.pool.getConnection();
    let row;
    try {
      await conn.beginTransaction();
      [row] = await conn.query(`SELECT id, order_ref, public_id, status FROM ${this.t.intents} WHERE id = ? FOR UPDATE`, [intentId]);
      if (!row || !allowed.includes(row.status)) {
        await conn.rollback();
        return null;
      }
      const claim = await conn.query(
        `UPDATE ${this.t.tx} SET claimed_at = NOW(3), claimed_ref = ? WHERE trx_id = ? AND claimed_at IS NULL`,
        [row.order_ref, trxId],
      );
      if (claim.affectedRows !== 1) {
        await conn.rollback();
        return null;
      }
      const hook = this.s.webhook ? 'pending' : null;
      await conn.query(
        `UPDATE ${this.t.intents}
            SET status = 'paid', pending_slot = NULL, paid_at = NOW(3), trx_id = ?, matched_by = ?,
                webhook_status = ?, webhook_attempts = 0, webhook_next_at = IF(? IS NULL, NULL, NOW(3)), webhook_error = NULL
          WHERE id = ?`,
        [trxId, by, hook, hook, intentId],
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err.errno === ER_DUP_ENTRY) {
        this.log.warn({ intentId, trxId, err: err.message }, 'payment could not be linked (reference already used)');
        return null;
      }
      throw err;
    } finally {
      conn.release();
    }
    const intent = this.toDto(await this.#row('id', intentId));
    const transaction = await this.transaction(trxId);
    this.log.info({ order: intent.order_ref, trxId, amount: intent.pay_amount, currency: intent.currency, by }, 'order paid');
    this.#notify(row);
    try {
      this.hooks.onPaid(intent, transaction);
    } catch (err) {
      this.log.error({ err }, 'onPaid hook failed');
    }
    return { intent, transaction };
  }

  /** Payments that stayed unlinked: report the ones that look related to an order (late, wrong amount, double). */
  async reviewUnmatched() {
    const rows = await this.pool.query(
      `SELECT trx_id, amount, currency, payer_name, payer_account, received_at FROM ${this.t.tx}
        WHERE claimed_at IS NULL
          AND received_at BETWEEN NOW(3) - INTERVAL 30 MINUTE AND NOW(3) - INTERVAL ? SECOND
        ORDER BY id DESC LIMIT 100`,
      [this.s.reviewAfterSec],
    );
    for (const tx of rows) {
      if (this.#reviewed.has(tx.trx_id)) continue;
      if (this.#reviewed.size > 5000) this.#reviewed.clear();
      this.#reviewed.add(tx.trx_id);
      const near = await this.#nearestIntent(tx);
      if (!near && !this.s.alertAllUnmatched) continue; // most likely a walk-in payment with the static QR
      const intent = near ? this.toDto(near) : null;
      let reason = 'no_order';
      if (intent) {
        if (near.pay_amount !== tx.amount) reason = tx.amount === near.amount ? 'paid_full_price' : 'amount_mismatch';
        else if (near.status === 'paid') reason = 'double_payment';
        else if (intent.status === 'expired' || near.status === 'cancelled') reason = 'late_payment';
        else reason = 'paid_before_order';
      }
      const transaction = { ...tx, received_at: dbTimeToIso(tx.received_at, this.tz) };
      this.log.warn({ trxId: tx.trx_id, amount: tx.amount, order: intent?.order_ref, reason }, 'payment needs review');
      try {
        this.hooks.onReview({ transaction, intent, reason });
      } catch (err) {
        this.log.error({ err }, 'onReview hook failed');
      }
    }
  }

  async #nearestIntent(tx) {
    const tolerance = tx.currency === 'KHR' ? '2000.00' : '0.50';
    const [row] = await this.pool.query(
      `SELECT * FROM ${this.t.intents}
        WHERE currency = ? AND ABS(pay_amount - ?) <= ?
          AND created_at BETWEEN ? - INTERVAL 1 HOUR AND ? + INTERVAL ${CLOCK_SKEW_SEC} SECOND
        ORDER BY (pay_amount = ?) DESC, ABS(pay_amount - ?), id DESC
        LIMIT 1`,
      [tx.currency, tx.amount, tolerance, tx.received_at, tx.received_at, tx.amount, tx.amount],
    );
    return row ?? null;
  }

  // ---------- helpers ----------

  /** Wake only the long-polls waiting for this order (API by order_ref, payment page by public id). */
  #notify(row) {
    this.bell?.ring(`o:${row.order_ref}`);
    this.bell?.ring(`p:${row.public_id}`);
  }

  #db(epochMs) {
    return toDbTime(new Date(epochMs), this.tz);
  }

  async #row(column, value) {
    const rows = await this.pool.query(`SELECT * FROM ${this.t.intents} WHERE ${column} = ? LIMIT 1`, [value]);
    return rows[0] ?? null;
  }

  #validate(input = {}) {
    const bad = (msg) => new IntentError(400, 'invalid_request', msg);
    const orderRef = String(input.order_ref ?? '').trim();
    if (!ORDER_REF_RE.test(orderRef)) throw bad('order_ref: 1-100 characters of A-Z a-z 0-9 _ . : # / -');
    const currency = normalizeCurrency(input.currency ?? 'USD');
    if (!currency) throw bad('currency must be USD or KHR');
    const amount = normalizeAmount(input.amount);
    if (!amount || toCents(amount) <= 0) throw bad('amount must be a positive number like 12.50');
    if (currency === 'KHR' && toCents(amount) % 100 !== 0) throw bad('KHR amounts must be whole riel');
    const ttlSec = input.ttl_sec == null ? this.s.ttlSec : Number(input.ttl_sec);
    if (!Number.isInteger(ttlSec) || ttlSec < 60 || ttlSec > this.s.maxTtlSec) throw bad(`ttl_sec must be 60-${this.s.maxTtlSec}`);
    let customerRef = null;
    if (input.customer_ref != null) {
      customerRef = String(input.customer_ref).trim();
      if (!customerRef || customerRef.length > 100) throw bad('customer_ref must be 1-100 characters');
    }
    let returnUrl = null;
    if (input.return_url != null) {
      try {
        const u = new URL(String(input.return_url));
        if (!/^https?:$/.test(u.protocol)) throw new Error('scheme');
        returnUrl = u.toString();
      } catch {
        throw bad('return_url must be an http(s) URL');
      }
      if (returnUrl.length > 500) throw bad('return_url is too long');
    }
    let metadata = null;
    if (input.metadata != null) {
      if (typeof input.metadata !== 'object' || Array.isArray(input.metadata)) throw bad('metadata must be a JSON object');
      metadata = JSON.stringify(input.metadata);
      if (metadata.length > 4000) throw bad('metadata is too large (max 4000 chars of JSON)');
    }
    return { orderRef, currency, amount, ttlSec, customerRef, returnUrl, metadata };
  }

  /** API view (for the shop's backend). */
  toDto = (row) => {
    if (!row) return null;
    const expired = row.status === 'pending' && fromDbTime(row.expires_at, this.tz).getTime() <= Date.now();
    const status = expired ? 'expired' : row.status;
    return {
      order_ref: row.order_ref,
      status,
      currency: row.currency,
      amount: row.amount,
      pay_amount: row.pay_amount,
      adjustment: fromCents(toCents(row.pay_amount) - toCents(row.amount)),
      created_at: dbTimeToIso(row.created_at, this.tz),
      expires_at: dbTimeToIso(row.expires_at, this.tz),
      paid_at: dbTimeToIso(row.paid_at, this.tz),
      trx_id: row.trx_id,
      matched_by: row.matched_by,
      pay_url: `${this.baseUrl}/pay/${row.public_id}`,
      qr_image_url: `${this.baseUrl}/pay/${row.public_id}/qr.png`,
      qr_string: status === 'pending' ? row.qr_string : null,
      customer_ref: row.customer_ref,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      webhook_status: row.webhook_status,
    };
  };

  /** Payment-page view (public; no internal data). */
  toPublic = (row) => {
    const dto = this.toDto(row);
    return {
      status: dto.status,
      merchant: this.merchant.merchantName,
      order_ref: dto.order_ref,
      currency: dto.currency,
      amount: dto.amount,
      pay_amount: dto.pay_amount,
      expires_at: fromDbTime(row.expires_at, this.tz).getTime(),
      paid_at: dto.paid_at,
      return_url: row.return_url,
      can_renew: dto.status === 'expired' && row.renewals < this.s.maxRenewals,
    };
  };
}
