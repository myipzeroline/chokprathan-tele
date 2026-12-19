import crypto from 'node:crypto';
import { buildDynamicKhqr } from './khqr.js';
import { normalizeAmount, normalizeCurrency } from './parser.js';
import { candidateAmounts, fromCents, toCents } from './money.js';
import { toDbTime, dbTimeToIso, fromDbTime } from './time.js';
import { uuidv7 } from './security.js';
import { searchSql } from './search.js';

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
const RETRYABLE = new Set([1213, 1205]); // deadlock, lock wait timeout: safe to run the statement again

/** Re-runs a statement / transaction that lost a lock race (InnoDB rolls it back completely). */
async function retrying(fn, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!RETRYABLE.has(err.errno) || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 10 * i + Math.random() * 30));
    }
  }
}

/**
 * Payment requests ("intents") for many merchants. Each unpaid order gets an amount that is UNIQUE among
 * the pending requests of the same ABA account (enforced by MariaDB) and a one-time KHQR with that amount
 * locked. A bank notification is linked to an order automatically only if
 *   - it came from the trusted ABA bot in the Telegram group of that same account (checked upstream),
 *   - its merchant name matches the account's QR (otherwise it is flagged, never matched),
 *   - account + currency + amount equal exactly one pending request,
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

  constructor({ pool, tables, tzOffsetMinutes, settings = {}, publicBaseUrl, bell, txBell, logger, hooks = {} }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.s = {
      ttlSec: 600, maxTtlSec: 1800, slots: 10, direction: 'down', graceSec: 180, lateMatchMin: 30,
      maxPendingPerCustomer: 3, maxRenewals: 5, reviewAfterSec: 20, alertAllUnmatched: false,
      ...settings,
    };
    this.baseUrl = String(publicBaseUrl).replace(/\/+$/, '');
    this.bell = bell;
    this.txBell = txBell;
    this.log = logger.child({ mod: 'intents' });
    this.hooks = { onPaid() {}, onReview() {}, ...hooks };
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
    const late = await this.matchLate();
    await this.reviewUnmatched();
    return matched + late;
  }

  // ---------- create / read / renew ----------

  /**
   * @param {{merchantId: number, account: object, input: object, createdVia?: string}} p
   *   account: the ABA account row (MerchantService.accountForPayment) whose KHQR is used.
   */
  async create({ merchantId, account, input, createdVia = null }) {
    const p = this.#validate(input);
    // (stale requests are expired by the background job; doing it here too made concurrent creates race)
    const existing = await this.#rowByOrder(merchantId, p.orderRef);
    if (existing) return this.#createExisting(existing, p, account);

    if (p.customerRef && this.s.maxPendingPerCustomer > 0) {
      const [{ n }] = await this.pool.query(
        `SELECT COUNT(*) AS n FROM ${this.t.intents}
          WHERE merchant_id = ? AND customer_ref = ? AND status = 'pending' AND expires_at > NOW(3)`,
        [merchantId, p.customerRef],
      );
      if (Number(n) >= this.s.maxPendingPerCustomer) {
        throw new IntentError(429, 'too_many_pending', `customer already has ${n} unpaid payment requests`);
      }
    }

    let template = account.khqr_template;
    for (const payAmount of candidateAmounts(p.amount, p.currency, this.s)) {
      let inserted = false;
      for (let attempt = 1; !inserted; attempt++) {
        const created = Date.now();
        const expires = created + p.ttlSec * 1000;
        const { qr, md5 } = buildDynamicKhqr(template, { amount: payAmount, currency: p.currency, createdAt: created, expiresAt: expires });
        let res;
        try {
          // INSERT … SELECT: only while the account still has the QR this request was built from and still belongs to
          // the shop; the shared lock waits for an account move in progress (ShopAdmin.moveAccount), then sees its result
          res = await retrying(() => this.pool.query(
            `INSERT INTO ${this.t.intents}
               (merchant_id, account_id, bank, public_id, order_ref, customer_ref, currency, amount, pay_amount, status, pending_slot,
                qr_string, qr_md5, return_url, metadata, created_via, created_at, expires_at)
             SELECT ?, ?, bank, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?, ?, ?, ?
               FROM ${this.t.accounts} WHERE id = ? AND khqr_template = ? AND merchant_id = ? LOCK IN SHARE MODE`,
            [merchantId, account.id, newPublicId(), p.orderRef, p.customerRef, p.currency, p.amount, payAmount, qr, md5,
              p.returnUrl, p.metadata, createdVia, this.#db(created), this.#db(expires), account.id, template, merchantId],
          ));
        } catch (err) {
          if (err.errno !== ER_DUP_ENTRY) throw err;
          if (/uq_merchant_order/.test(err.message)) return this.#createExisting(await this.#rowByOrder(merchantId, p.orderRef), p, account);
          if (/uq_account_pending_amount/.test(err.message)) break; // amount taken by another pending order of this account
          throw err;
        }
        inserted = res.affectedRows === 1;
        if (!inserted) template = await this.#currentTemplate(account.id, attempt, merchantId); // the QR was replaced (or the account moved)
      }
      if (!inserted) continue;
      const intent = this.toDto(await this.#rowByOrder(merchantId, p.orderRef));
      this.log.info({ merchantId, account: account.id, order: p.orderRef, amount: p.amount, payAmount, currency: p.currency }, 'payment request created');
      return { created: true, intent };
    }
    throw new IntentError(503, 'no_free_amount',
      `all ${this.s.slots} unique amounts near ${p.amount} ${p.currency} are in use; try again in a few minutes`);
  }

  async #createExisting(row, p, account) {
    const dto = this.toDto(row);
    if (row.status === 'paid') return { created: false, intent: dto };
    const sameOrder = row.amount === p.amount && row.currency === p.currency && row.account_id === account.id;
    if (row.pending_slot === 1) {
      // Its QR can still be paid (pending, just expired, or cancelled before it expired), so its amount stays
      // with this order. Never hand that amount to anyone else, and never change it under the customer.
      if (!sameOrder) {
        throw new IntentError(409, 'order_ref_in_use',
          'this order_ref has a payment request whose QR can still be paid; use a new order_ref (e.g. leave it out to get a UUID)', dto);
      }
      if (dto.status === 'pending') return { created: false, intent: dto }; // idempotent retry
      return { created: true, intent: await this.#renew(row, p, false, account, { keepAmount: true }) };
    }
    // the old QR stopped being payable long ago: a fresh amount and QR for the same order
    return { created: true, intent: await this.#renew(row, p, false, account) };
  }

  async #account(id) {
    const [a] = await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE id = ?`, [id]);
    return a ?? null;
  }

  /**
   * The account's QR right now, after a payment request found it replaced (gives up after 3 tries); an account that
   * now belongs to another shop (moved by the superadmin) is not this shop's any more.
   */
  async #currentTemplate(accountId, attempt, merchantId) {
    const acc = await this.#account(accountId);
    if (acc && acc.merchant_id !== merchantId) throw new IntentError(404, 'account_not_found', 'no such account in this shop');
    if (attempt >= 3 || !acc?.khqr_template) throw new IntentError(409, 'account_changed', 'the account QR changed meanwhile; try again');
    return acc.khqr_template;
  }

  async #renew(row, p, countRenewal, account = null, { keepAmount = false } = {}) {
    let acc = account ?? (await this.#account(row.account_id));
    if (!acc || acc.status !== 'active') throw new IntentError(409, 'account_not_ready', 'this ABA account cannot take payments right now');
    // keepAmount: the row has reserved its amount since it was created -> same amount and same start of the
    // matching window, only a new QR and expiry (so an old QR paid late still pays this same order)
    const others = candidateAmounts(p.amount, p.currency, this.s);
    const candidates = keepAmount ? [row.pay_amount, ...others.filter((a) => a !== row.pay_amount)] : others;
    for (const payAmount of candidates) {
      for (let attempt = 1; ; attempt++) {
        const created = Date.now();
        const expires = created + p.ttlSec * 1000;
        const kept = keepAmount && payAmount === row.pay_amount;
        const { qr, md5 } = buildDynamicKhqr(acc.khqr_template, { amount: payAmount, currency: p.currency, createdAt: created, expiresAt: expires });
        let res;
        try {
          // only while the account still has the QR this one was built from
          res = await retrying(() => this.pool.query(
            `UPDATE ${this.t.intents}
                SET account_id = ?, bank = ?, currency = ?, amount = ?, pay_amount = ?, status = 'pending', pending_slot = 1,
                    qr_string = ?, qr_md5 = ?, created_at = ?, expires_at = ?, renewals = renewals + ?,
                    customer_ref = COALESCE(?, customer_ref), return_url = COALESCE(?, return_url), metadata = COALESCE(?, metadata)
              WHERE id = ? AND status <> 'paid'
                AND EXISTS (SELECT 1 FROM ${this.t.accounts} a WHERE a.id = ? AND a.khqr_template = ? AND a.merchant_id = ? LOCK IN SHARE MODE)`,
            [acc.id, acc.bank, p.currency, p.amount, payAmount, qr, md5, kept ? row.created_at : this.#db(created), this.#db(expires),
              countRenewal ? 1 : 0, p.customerRef ?? null, p.returnUrl ?? null, p.metadata ?? null, row.id, acc.id, acc.khqr_template, row.merchant_id],
          ));
        } catch (err) {
          if (err.errno === ER_DUP_ENTRY && /uq_account_pending_amount/.test(err.message)) break; // next amount
          throw err;
        }
        const fresh = await this.#row('id', row.id);
        if (res.affectedRows === 1) {
          this.#notify(row);
          this.log.info({ merchantId: row.merchant_id, order: row.order_ref, payAmount, kept }, 'payment request renewed');
          return this.toDto(fresh);
        }
        if (fresh.status === 'paid') return this.toDto(fresh); // paid meanwhile: return that state
        acc = { ...acc, khqr_template: await this.#currentTemplate(acc.id, attempt, row.merchant_id) }; // the QR was replaced (or the account moved)
      }
    }
    throw new IntentError(503, 'no_free_amount', `all unique amounts near ${p.amount} ${p.currency} are in use; try again shortly`);
  }

  /** Customer-side "get a new QR" for an expired request (from the payment page). */
  async renewPublic(publicId) {
    const row = await this.#row('public_id', publicId);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    const dto = this.toDto(row);
    if (dto.status !== 'expired') throw new IntentError(409, 'not_expired', `payment request is ${dto.status}`, this.toPublic(row));
    if (row.renewals >= this.s.maxRenewals) throw new IntentError(429, 'too_many_renewals', 'please start a new order');
    let ttlSec = Math.round((fromDbTime(row.expires_at, this.tz) - fromDbTime(row.created_at, this.tz)) / 1000);
    if (!(ttlSec >= 60 && ttlSec <= this.s.maxTtlSec)) ttlSec = this.s.ttlSec; // keep the original lifetime when sane
    await this.#renew(row, { amount: row.amount, currency: row.currency, ttlSec }, true, null, { keepAmount: row.pending_slot === 1 });
    return this.toPublic(await this.#row('id', row.id));
  }

  async cancel(merchantId, orderRef) {
    // The customer may still have the QR open and it stays payable until it expires, so the amount stays reserved
    // (pending_slot) until then (+ grace): a late payment is reported, never matched to another order.
    const res = await retrying(() => this.pool.query(
      `UPDATE ${this.t.intents} SET status = 'cancelled' WHERE merchant_id = ? AND order_ref = ? AND status = 'pending'`,
      [merchantId, orderRef],
    ));
    const row = await this.#rowByOrder(merchantId, orderRef);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    if (row.status === 'paid') throw new IntentError(409, 'already_paid', 'this order is already paid', this.toDto(row));
    if (res.affectedRows) this.#notify(row);
    return this.toDto(row);
  }

  async getByOrderRef(merchantId, orderRef) {
    return this.toDto(await this.#rowByOrder(merchantId, orderRef));
  }

  async getByPublicId(merchantId, publicId) {
    const row = await this.#row('public_id', publicId);
    return row && row.merchant_id === merchantId ? this.toDto(row) : null;
  }

  async getRowByPublicId(publicId) {
    return this.#row('public_id', publicId);
  }

  /**
   * One page (1-based, newest first) of payment requests and how many match in all. merchantId null = every
   * merchant. q: order ref, public id or customer ref (any case, % and _ literal), or an exact amount.
   */
  async page({ merchantId = null, status = null, accountId = null, q = null, page = 1, pageSize = 50, withPayments = true } = {}) {
    const where = [];
    const params = [];
    if (merchantId != null) {
      where.push('i.merchant_id = ?');
      params.push(merchantId);
    }
    if (accountId) {
      where.push('i.account_id = ?');
      params.push(accountId);
    }
    if (status === 'pending') where.push(`i.status = 'pending' AND i.expires_at > NOW(3)`);
    else if (status === 'expired') where.push(`(i.status = 'expired' OR (i.status = 'pending' AND i.expires_at <= NOW(3)))`);
    else if (status) {
      where.push('i.status = ?');
      params.push(status);
    }
    const search = searchSql(q, { ascii: ['i.order_ref', 'i.public_id'], text: ['i.customer_ref'], amounts: ['i.amount', 'i.pay_amount'] });
    if (search) {
      where.push(search.sql);
      params.push(...search.params);
    }
    const sql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [{ n }] = await this.pool.query(`SELECT COUNT(*) AS n FROM ${this.t.intents} i ${sql}`, params);
    // the received payment that paid it: payer, amount received (in its own currency) and when the money arrived
    // (paid_at is the moment of the match, which for a manual link is when someone linked it). withPayments false:
    // left out, as received payments need their own right (transactions.view).
    const rows = await this.pool.query(
      `SELECT i.*, a.khqr_name AS account_name, a.label AS account_label,
              x.amount AS paid_amount, x.currency AS paid_currency, x.payer_name, x.payer_account, x.received_at AS money_at
         FROM ${this.t.intents} i
         LEFT JOIN ${this.t.accounts} a ON a.id = i.account_id
         LEFT JOIN ${this.t.tx} x ON x.trx_id = i.trx_id AND x.merchant_id = i.merchant_id
        ${sql} ORDER BY i.id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    const payment = (r) => (!withPayments ? {} : {
      paid_amount: r.paid_amount ?? null, paid_currency: r.paid_currency ?? null,
      payer_name: r.payer_name ?? null, payer_account: r.payer_account ?? null, money_at: dbTimeToIso(r.money_at, this.tz),
    });
    return {
      rows: rows.map((r) => ({ row_id: r.id, account_label: r.account_label, ...payment(r), ...this.toDto(r) })),
      total: Number(n),
    };
  }

  async transaction(trxId) {
    if (!trxId) return null;
    const [row] = await this.pool.query(
      `SELECT trx_id, bank, apv, amount, currency, payer_name, payer_account, method, merchant, paid_at, received_at, source
         FROM ${this.t.tx} WHERE trx_id = ?`,
      [trxId],
    );
    if (!row) return null;
    return { ...row, paid_at: dbTimeToIso(row.paid_at, this.tz), received_at: dbTimeToIso(row.received_at, this.tz) };
  }

  // ---------- matching ----------

  async expireStale() {
    // pending -> expired, and both expired and cancelled requests give their amount back once their QR can no
    // longer be paid (expiry + grace for slow notifications)
    const res = await retrying(() => this.pool.query(
      `UPDATE ${this.t.intents} SET status = IF(status = 'pending', 'expired', status), pending_slot = NULL
        WHERE status IN ('pending', 'cancelled') AND pending_slot = 1 AND expires_at < NOW(3) - INTERVAL ? SECOND`,
      [this.s.graceSec],
    ));
    return res.affectedRows;
  }

  async matchPending() {
    const lookbackSec = this.s.maxTtlSec + this.s.graceSec + 60;
    const pairs = await this.pool.query(
      `SELECT i.id AS intent_id, t.trx_id
         FROM ${this.t.tx} t
         JOIN ${this.t.intents} i
           ON i.pending_slot = 1 AND i.status = 'pending' AND i.account_id = t.account_id AND i.currency = t.currency AND i.pay_amount = t.amount
          AND i.created_at <= t.received_at + INTERVAL ${CLOCK_SKEW_SEC} SECOND
          AND t.received_at <= i.expires_at + INTERVAL ? SECOND
        WHERE t.claimed_at IS NULL AND t.account_id IS NOT NULL AND t.review_flag IS NULL
          AND t.received_at >= NOW(3) - INTERVAL ? SECOND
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

  /** Staff: link a specific payment to an order (after a review alert). Same account, and reported by that account's bank. */
  async manualMatch(merchantId, orderRef, trxId, { force = false } = {}) {
    const row = await this.#rowByOrder(merchantId, orderRef);
    if (!row) throw new IntentError(404, 'not_found', 'payment request not found');
    if (row.status === 'paid') throw new IntentError(409, 'already_paid', 'this order is already paid', this.toDto(row));
    const [tx] = await this.pool.query(
      `SELECT trx_id, merchant_id, bank, amount, currency, account_id, claimed_at, claimed_ref FROM ${this.t.tx} WHERE trx_id = ?`, [trxId]);
    // another shop's payment answers like an unknown one: shops cannot probe what others received
    if (!tx || tx.merchant_id !== merchantId) throw new IntentError(404, 'transaction_not_found', 'no transaction with this trx_id');
    if (tx.account_id !== row.account_id) {
      throw new IntentError(409, 'wrong_account', 'this payment went to a different account than the order');
    }
    // another bank's bot posted it in this account's group (flagged bank_mismatch): it is not this account's money
    if (tx.bank !== (row.bank ?? 'ABA')) {
      throw new IntentError(409, 'wrong_bank', `this payment was reported by ${tx.bank}, but the order's account is at ${row.bank ?? 'ABA'}`);
    }
    if (tx.claimed_at) throw new IntentError(409, 'transaction_already_used', `already used by ${tx.claimed_ref}`);
    const fits = tx.currency === row.currency && (tx.amount === row.pay_amount || tx.amount === row.amount);
    if (!fits && !force) {
      throw new IntentError(409, 'amount_mismatch',
        `payment is ${tx.amount} ${tx.currency} but the order expects ${row.pay_amount} ${row.currency}; send force=true to link anyway`);
    }
    const linked = await this.#link(row.id, trxId, 'manual', ['pending', 'expired', 'cancelled'], true);
    if (!linked) throw new IntentError(409, 'conflict', 'could not link (changed meanwhile), try again');
    return linked.intent;
  }

  /**
   * Undo a link (wrong order): the payment becomes unlinked again and can be linked elsewhere; the order is
   * cancelled (the shop may create a new request with the same order_ref) and its website gets payment.unlinked.
   */
  async unlink(merchantId, trxId) {
    const { intentId, before } = await retrying(() => this.#unlinkTx(merchantId, trxId));
    const row = await this.#row('id', intentId);
    this.#notify(row);
    this.log.info({ merchantId, order: row.order_ref, trxId }, 'payment unlinked from order');
    return { intent: this.toDto(row), before };
  }

  async #unlinkTx(merchantId, trxId) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [tx] = await conn.query(`SELECT id, merchant_id, intent_id FROM ${this.t.tx} WHERE trx_id = ? FOR UPDATE`, [trxId]);
      if (!tx || tx.merchant_id !== merchantId) throw new IntentError(404, 'transaction_not_found', 'no transaction with this trx_id');
      if (tx.intent_id == null) throw new IntentError(409, 'not_linked', 'this payment is not linked to an order');
      const [row] = await conn.query(`SELECT id, status, trx_id, matched_by FROM ${this.t.intents} WHERE id = ? FOR UPDATE`, [tx.intent_id]);
      await conn.query(`UPDATE ${this.t.tx} SET intent_id = NULL, claimed_ref = NULL, claimed_at = NULL WHERE id = ?`, [tx.id]);
      await conn.query(
        `UPDATE ${this.t.intents}
            SET status = 'cancelled', trx_id = NULL, matched_by = NULL, paid_at = NULL, pending_slot = NULL,
                webhook_event = 'payment.unlinked', webhook_seq = webhook_seq + 1, webhook_status = 'pending', webhook_attempts = 0,
                webhook_next_at = NOW(3), webhook_error = NULL
          WHERE id = ?`,
        [row.id],
      );
      await conn.commit();
      return { intentId: row.id, before: { status: row.status, trx_id: row.trx_id, matched_by: row.matched_by } };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async #link(intentId, trxId, by, allowed, ignoreFlag = false) {
    const row = await retrying(() => this.#linkTx(intentId, trxId, by, allowed, ignoreFlag));
    if (!row) return null;
    const intent = this.toDto(await this.#row('id', intentId));
    const transaction = await this.transaction(trxId);
    this.log.info({ merchantId: row.merchant_id, order: intent.order_ref, trxId, amount: intent.pay_amount, currency: intent.currency, by }, 'order paid');
    this.#notify(row);
    try {
      this.hooks.onPaid(intent, transaction);
    } catch (err) {
      this.log.error({ err }, 'onPaid hook failed');
    }
    return { intent, transaction };
  }

  /** One DB transaction: lock the request, claim the payment, mark paid. Returns the request row or null. */
  async #linkTx(intentId, trxId, by, allowed, ignoreFlag) {
    const conn = await this.pool.getConnection();
    let row;
    try {
      await conn.beginTransaction();
      [row] = await conn.query(
        `SELECT id, merchant_id, account_id, order_ref, public_id, status FROM ${this.t.intents} WHERE id = ? FOR UPDATE`, [intentId]);
      if (!row || !allowed.includes(row.status)) {
        await conn.rollback();
        return null;
      }
      const claim = await conn.query(
        `UPDATE ${this.t.tx} SET claimed_at = NOW(3), claimed_ref = ?, intent_id = ?
          WHERE trx_id = ? AND claimed_at IS NULL AND account_id = ? ${ignoreFlag ? '' : 'AND review_flag IS NULL'}`,
        [row.order_ref, row.id, trxId, row.account_id],
      );
      if (claim.affectedRows !== 1) {
        await conn.rollback();
        return null;
      }
      await conn.query(
        `UPDATE ${this.t.intents}
            SET status = 'paid', pending_slot = NULL, paid_at = NOW(3), trx_id = ?, matched_by = ?,
                webhook_event = 'payment.paid', webhook_seq = webhook_seq + 1, webhook_status = 'pending', webhook_attempts = 0,
                webhook_next_at = NOW(3), webhook_error = NULL
          WHERE id = ?`,
        [trxId, by, intentId],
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
    return row;
  }

  /** Payments that stayed unlinked: report the ones that look related to an order, plus anything suspicious. */
  /**
   * A payment for an expired request (its QR timed out while the customer was paying, or the notification came late)
   * still pays it — up to lateMatchMin minutes after the expiry, and only when no other request of that account had
   * the same amount in that time, so it cannot be anybody else's. A cancelled request is never paid this way (the
   * shop cancelled it on purpose); anything doubtful stays for review.
   */
  async matchLate() {
    const lateMin = Number(this.s.lateMatchMin) || 0;
    if (lateMin <= 0) return 0;
    const windowSec = this.s.maxTtlSec + lateMin * 60;
    const pairs = await this.pool.query(
      `SELECT i.id AS intent_id, t.trx_id
         FROM ${this.t.tx} t
         JOIN ${this.t.intents} i
           ON i.account_id = t.account_id AND i.currency = t.currency AND i.pay_amount = t.amount AND i.status = 'expired'
          AND i.created_at <= t.received_at + INTERVAL ${CLOCK_SKEW_SEC} SECOND
          AND t.received_at <= i.expires_at + INTERVAL ? MINUTE
        WHERE t.claimed_at IS NULL AND t.account_id IS NOT NULL AND t.review_flag IS NULL
          AND t.received_at >= NOW(3) - INTERVAL ? SECOND
          AND NOT EXISTS (SELECT 1 FROM ${this.t.intents} o
                           WHERE o.account_id = i.account_id AND o.currency = i.currency AND o.pay_amount = i.pay_amount AND o.id <> i.id
                             AND o.created_at BETWEEN t.received_at - INTERVAL ? SECOND AND t.received_at + INTERVAL ${CLOCK_SKEW_SEC} SECOND)
        ORDER BY t.id`,
      [lateMin, windowSec, windowSec],
    );
    let linked = 0;
    for (const p of pairs) {
      if (await this.#link(p.intent_id, p.trx_id, 'late', ['expired'])) linked++;
    }
    return linked;
  }

  async reviewUnmatched() {
    const rows = await this.pool.query(
      `SELECT trx_id, merchant_id, account_id, amount, currency, payer_name, payer_account, merchant, review_flag, received_at
         FROM ${this.t.tx}
        WHERE claimed_at IS NULL
          AND received_at BETWEEN NOW(3) - INTERVAL 30 MINUTE AND NOW(3) - INTERVAL ? SECOND
        ORDER BY id DESC LIMIT 100`,
      [this.s.reviewAfterSec],
    );
    for (const tx of rows) {
      if (this.#reviewed.has(tx.trx_id)) continue;
      if (this.#reviewed.size > 5000) this.#reviewed.clear();
      this.#reviewed.add(tx.trx_id);
      let reason = null;
      let intent = null;
      let platform = true;
      if (tx.account_id == null) reason = 'unrouted';
      else if (tx.review_flag) reason = tx.review_flag;
      else {
        const near = await this.#nearestIntent(tx);
        // no order near it: most likely a transfer straight to the account. The shop hears of it in its group; the
        // platform chat only with ALERT_ALL_UNMATCHED.
        if (!near) platform = this.s.alertAllUnmatched;
        intent = near ? this.toDto(near) : null;
        reason = 'no_order';
        if (intent) {
          if (near.pay_amount !== tx.amount) reason = tx.amount === near.amount ? 'paid_full_price' : 'amount_mismatch';
          else if (near.status === 'paid') reason = 'double_payment';
          else if (intent.status === 'expired' || near.status === 'cancelled') reason = 'late_payment';
          else reason = 'paid_before_order';
        }
      }
      const transaction = { ...tx, received_at: dbTimeToIso(tx.received_at, this.tz) };
      this.log.warn({ trxId: tx.trx_id, merchantId: tx.merchant_id, amount: tx.amount, order: intent?.order_ref, reason }, 'payment needs review');
      try {
        this.hooks.onReview({ transaction, intent, reason, platform });
      } catch (err) {
        this.log.error({ err }, 'onReview hook failed');
      }
    }
  }

  async #nearestIntent(tx) {
    const tolerance = tx.currency === 'KHR' ? '2000.00' : '0.50';
    const [row] = await this.pool.query(
      `SELECT i.*, a.khqr_name AS account_name FROM ${this.t.intents} i LEFT JOIN ${this.t.accounts} a ON a.id = i.account_id
        WHERE i.account_id = ? AND i.currency = ? AND ABS(i.pay_amount - ?) <= ?
          AND i.created_at BETWEEN ? - INTERVAL 1 HOUR AND ? + INTERVAL ${CLOCK_SKEW_SEC} SECOND
        ORDER BY (i.pay_amount = ?) DESC, ABS(i.pay_amount - ?), i.id DESC
        LIMIT 1`,
      [tx.account_id, tx.currency, tx.amount, tolerance, tx.received_at, tx.received_at, tx.amount, tx.amount],
    );
    return row ?? null;
  }

  // ---------- helpers ----------

  /** Wake only the long-polls waiting for this order (API by public id / order, payment page by public id). */
  #notify(row) {
    this.bell?.ring(`o:${row.merchant_id}:${row.order_ref}`);
    this.bell?.ring(`p:${row.public_id}`);
  }

  #db(epochMs) {
    return toDbTime(new Date(epochMs), this.tz);
  }

  async #row(column, value) {
    const rows = await this.pool.query(
      `SELECT i.*, a.khqr_name AS account_name FROM ${this.t.intents} i LEFT JOIN ${this.t.accounts} a ON a.id = i.account_id
        WHERE i.${column} = ? LIMIT 1`,
      [value],
    );
    return rows[0] ?? null;
  }

  async #rowByOrder(merchantId, orderRef) {
    const rows = await this.pool.query(
      `SELECT i.*, a.khqr_name AS account_name FROM ${this.t.intents} i LEFT JOIN ${this.t.accounts} a ON a.id = i.account_id
        WHERE i.merchant_id = ? AND i.order_ref = ? LIMIT 1`,
      [merchantId, orderRef],
    );
    return rows[0] ?? null;
  }

  #validate(input = {}) {
    const bad = (msg) => new IntentError(400, 'invalid_request', msg);
    // no order_ref given: a fresh UUIDv7 (e.g. 01a23051-e083-79db-a14d-0a2507976044), so it can never collide
    const orderRef = String(input.order_ref ?? '').trim() || uuidv7();
    if (!ORDER_REF_RE.test(orderRef)) throw bad('order_ref: 1-100 characters of A-Z a-z 0-9 _ . : # / - (or leave it out to get a UUID)');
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

  /** API view (merchant backend). */
  toDto = (row) => {
    if (!row) return null;
    const expired = row.status === 'pending' && fromDbTime(row.expires_at, this.tz).getTime() <= Date.now();
    const status = expired ? 'expired' : row.status;
    return {
      id: row.public_id,
      merchant_id: row.merchant_id,
      account_id: row.account_id,
      bank: row.bank ?? 'ABA',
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
      merchant: row.account_name ?? '',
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
