import fs from 'node:fs/promises';
import path from 'node:path';
import { userActor } from './audit.js';
import { feeOf } from './fees.js';
import { idList } from './rbac.js';

export class ShopAdminError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const notFound = (what) => new ShopAdminError(404, 'not_found', what);
/** Backups this class writes: "<time>-move-account-<id>.json" and "<time>-shop-<id>-<code>.json". */
export const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(shop-\d+-[A-Z0-9]+|move-account-\d+)\.json$/;
const stamp = (date) => date.toISOString().replace(/[:.]/g, '-');

/**
 * The superadmin's tools that take a shop's data somewhere else: moving an unused bank account to another shop, and
 * deleting a shop. Each runs in one transaction, keeps a JSON copy of the rows it touches in the backups folder
 * (0700, files 0600) and writes the change log; payments the bot stored from its 15 s group cache meanwhile are
 * swept `sweepMs` later (null: tests call the sweep themselves).
 */
export class ShopAdmin {
  constructor({ pool, tables, audit, merchants, backupDir, logger, sweepMs = 20_000, batch = 1000 }) {
    this.batch = batch;
    this.pool = pool;
    this.t = tables;
    this.audit = audit;
    this.merchants = merchants;
    this.dir = backupDir;
    this.log = logger.child({ mod: 'shop-admin' });
    this.sweepMs = sweepMs;
  }

  async #writeBackup(name, content) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(this.dir, name), `${JSON.stringify(content, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
    return name;
  }

  #later(what, fn) {
    if (this.sweepMs == null) return;
    setTimeout(() => fn().catch((err) => this.log.error({ err: err.message }, `${what} sweep failed`)), this.sweepMs).unref();
  }

  // ---------- moving a bank account ----------

  async #moveFacts(q, accountId, fromId) {
    const [[{ n }], money, [{ u }]] = await Promise.all([
      q(`SELECT COUNT(*) AS n FROM ${this.t.intents} WHERE account_id = ?`, [accountId]),
      q(`SELECT currency, COUNT(*) AS count, SUM(amount) AS total FROM ${this.t.tx} WHERE account_id = ? AND merchant_id = ?
          GROUP BY currency ORDER BY currency DESC`, [accountId, fromId]),
      q(`SELECT COUNT(*) AS u FROM ${this.t.unparsed} WHERE account_id = ? AND merchant_id = ?`, [accountId, fromId]),
    ]);
    return {
      requests: Number(n),
      payments: { count: money.reduce((s, m) => s + Number(m.count), 0), money: money.map((m) => ({ currency: m.currency, total: String(m.total) })) },
      unparsed: Number(u),
    };
  }

  /** What moving the account to that shop would take along, or why it cannot move ('has_requests', 'same_shop'). */
  async movePreview(accountId, toMerchantId = null) {
    const [a] = await this.pool.query(`SELECT * FROM ${this.t.accounts} WHERE id = ?`, [accountId]);
    if (!a) throw notFound('ไม่พบบัญชีนี้');
    const from = await this.merchants.getRow(a.merchant_id);
    const to = toMerchantId == null ? null : await this.merchants.getRow(toMerchantId);
    if (toMerchantId != null && !to) throw notFound('ไม่พบร้านค้า');
    const facts = await this.#moveFacts((sql, params) => this.pool.query(sql, params), a.id, a.merchant_id);
    const why = to && to.id === a.merchant_id ? 'same_shop' : facts.requests ? 'has_requests' : null;
    const shop = (m) => m && { id: m.id, code: m.code, name: m.name, status: m.status };
    return {
      account: { id: a.id, bank: a.bank, label: a.label, khqr_name: a.khqr_name, tg_chat_title: a.tg_chat_title ?? null },
      from: shop(from), to: shop(to), ...facts, can_move: Boolean(to) && !why, why,
    };
  }

  /**
   * Gives an unused account to another shop: its payments (each takes the new shop's fee rate), its unread messages
   * and its waiting Telegram notices go along; its group, QR, label and status stay. Refused while the old shop has
   * any payment request on it (matching pairs requests and payments by account only). Logged in both shops.
   */
  async moveAccount(accountId, toMerchantId, { reason }, actor, ip = null) {
    const why = String(reason ?? '').trim();
    if (why.length < 3) throw new ShopAdminError(400, 'invalid_request', 'ต้องใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
    const conn = await this.pool.getConnection();
    let result;
    try {
      await conn.beginTransaction();
      // the row lock makes a request being created on this account wait, and then see the new shop
      const [a] = await conn.query(`SELECT * FROM ${this.t.accounts} WHERE id = ? FOR UPDATE`, [accountId]);
      if (!a) throw notFound('ไม่พบบัญชีนี้');
      // shared lock: a delete of the target shop in progress is waited for, then seen
      const [to] = await conn.query(`SELECT id, code, name FROM ${this.t.merchants} WHERE id = ? LOCK IN SHARE MODE`, [toMerchantId]);
      if (!to) throw notFound('ไม่พบร้านค้า');
      const fromId = a.merchant_id;
      if (to.id === fromId) throw new ShopAdminError(409, 'same_shop', 'บัญชีอยู่ที่ร้านนี้อยู่แล้ว');
      const [{ n }] = await conn.query(`SELECT COUNT(*) AS n FROM ${this.t.intents} WHERE account_id = ?`, [a.id]);
      if (Number(n)) throw new ShopAdminError(409, 'has_requests', 'บัญชีนี้มีคำขอชำระเงินของร้านเดิมแล้ว ย้ายไม่ได้');
      const payments = await conn.query(`SELECT * FROM ${this.t.tx} WHERE account_id = ? AND merchant_id = ? FOR UPDATE`, [a.id, fromId]);
      const unparsed = await conn.query(`SELECT * FROM ${this.t.unparsed} WHERE account_id = ? AND merchant_id = ? FOR UPDATE`, [a.id, fromId]);
      const notices = a.tg_chat_id == null ? [] : await conn.query(
        `SELECT * FROM ${this.t.tgOutbox} WHERE chat_id = ? AND merchant_id = ? AND status = 'pending' FOR UPDATE`, [a.tg_chat_id, fromId]);
      const at = new Date();
      const backup = await this.#writeBackup(`${stamp(at)}-move-account-${a.id}.json`, {
        kind: 'move', version: 1, at: at.toISOString(), actor: userActor(actor).label, reason: why, from: fromId, to: to.id,
        account: a, tables: { transactions: payments, unparsed, tg_outbox: notices },
      });
      await conn.query(`UPDATE ${this.t.accounts} SET merchant_id = ? WHERE id = ?`, [to.id, a.id]);
      const moved = await this.#movePayments(conn, a.id, fromId, to.id);
      await conn.query(`UPDATE ${this.t.unparsed} SET merchant_id = ? WHERE account_id = ? AND merchant_id = ?`, [to.id, a.id, fromId]);
      if (notices.length) {
        await conn.query(`UPDATE ${this.t.tgOutbox} SET merchant_id = ? WHERE id IN (${notices.map(() => '?').join(', ')})`, [to.id, ...notices.map((x) => x.id)]);
      }
      await conn.commit();
      result = { account_id: a.id, from: fromId, to: to.id, payments: moved, unparsed: unparsed.length, notices: notices.length, backup };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    this.merchants.invalidate(); // the group's next message goes to the new shop
    const entry = {
      actor: userActor(actor), action: 'account.update', target: String(accountId), ip, reason: why,
      changes: { merchant_id: [result.from, result.to] },
      details: { payments: result.payments, unparsed: result.unparsed, notices: result.notices, backup: result.backup },
    };
    await this.audit?.record({ ...entry, merchantId: result.from });
    await this.audit?.record({ ...entry, merchantId: result.to });
    this.log.info({ accountId, from: result.from, to: result.to, payments: result.payments }, 'bank account moved to another shop');
    this.#later('account move', () => this.sweepAccount(accountId, result.from, result.to));
    return result;
  }

  /** The account's payments still with the old shop go to the new one, at its fee rate (not those linked to an order). */
  async #movePayments(q, accountId, fromId, toId) {
    const res = await q.query(
      `UPDATE ${this.t.tx} x
          SET x.fee = (SELECT ${feeOf(this.t, 'x', 'm')} FROM ${this.t.merchants} m WHERE m.id = ?), x.merchant_id = ?
        WHERE x.account_id = ? AND x.merchant_id = ? AND x.intent_id IS NULL`,
      [toId, toId, accountId, fromId],
    );
    return res.affectedRows;
  }

  /**
   * After a move: payments (and unread messages) the bot stored for the account with the old shop, from the group
   * cache it had before the move, go to the new shop too. Returns how many payments moved.
   */
  async sweepAccount(accountId, fromId, toId) {
    const moved = await this.#movePayments(this.pool, accountId, fromId, toId);
    await this.pool.query(`UPDATE ${this.t.unparsed} SET merchant_id = ? WHERE account_id = ? AND merchant_id = ?`, [toId, accountId, fromId]);
    if (moved) {
      const entry = { action: 'account.update', target: String(accountId), details: { swept_payments: moved, from: fromId, to: toId } };
      await this.audit?.record({ ...entry, merchantId: fromId });
      await this.audit?.record({ ...entry, merchantId: toId });
      this.log.info({ accountId, moved }, 'payments stored during an account move swept to the new shop');
    }
    return moved;
  }

  // ---------- deleting a shop ----------

  /** The tables holding a shop's rows (merchant_id): backup / preview name, key for batches, secrets left out. */
  #owned() {
    return [
      { key: 'tg_outbox', count: 'notices', table: this.t.tgOutbox, order: 'id' },
      { key: 'idempotency', count: 'idempotency', table: this.t.idempotency, order: 'idem_key' },
      { key: 'api_keys', count: 'api_keys', table: this.t.apiKeys, order: 'id', secrets: ['secret_enc'] },
      { key: 'users', count: 'users', table: this.t.users, order: 'id', secrets: ['password_hash', 'totp_secret_enc'] },
      { key: 'intents', count: 'requests', table: this.t.intents, order: 'id' },
      { key: 'transactions', count: 'payments', table: this.t.tx, order: 'id' },
      { key: 'unparsed', count: 'unparsed', table: this.t.unparsed, order: 'id' },
      { key: 'accounts', count: 'accounts', table: this.t.accounts, order: 'id' },
    ];
  }

  /** Platform staff whose shop list holds the shop: their list without it; left_empty = no shop and no group left. */
  async #staffWith(q, merchantId, lock = '') {
    const rows = await q.query(`SELECT id, email, name, merchant_ids, group_ids FROM ${this.t.users}
      WHERE merchant_id IS NULL AND merchant_ids IS NOT NULL${lock}`);
    return rows.filter((u) => idList(u.merchant_ids).includes(Number(merchantId))).map((u) => {
      const before = idList(u.merchant_ids);
      const after = before.filter((id) => id !== Number(merchantId));
      return { id: u.id, email: u.email, name: u.name, before, after, left_empty: !after.length && !(idList(u.group_ids) ?? []).length };
    });
  }

  async #money(q, merchantId) {
    const rows = await q.query(`SELECT currency, COUNT(*) AS count, SUM(amount) AS total FROM ${this.t.tx} WHERE merchant_id = ?
      GROUP BY currency ORDER BY currency DESC`, [merchantId]);
    return rows.map((m) => ({ currency: m.currency, count: Number(m.count), total: String(m.total) }));
  }

  /** What deleting the shop would remove, the staff lists it leaves, and whether it may go now ('not_suspended'). */
  async deletePreview(merchantId) {
    const m = await this.merchants.getRow(merchantId);
    if (!m) throw notFound('ไม่พบร้านค้า');
    const counts = {};
    for (const o of this.#owned()) {
      const [{ n }] = await this.pool.query(`SELECT COUNT(*) AS n FROM ${o.table} WHERE merchant_id = ?`, [m.id]);
      counts[o.count] = Number(n);
    }
    const staff = await this.#staffWith(this.pool, m.id);
    return {
      merchant: { id: m.id, code: m.code, name: m.name, status: m.status }, counts, money: await this.#money(this.pool, m.id),
      staff: staff.map(({ id, email, name, left_empty: leftEmpty }) => ({ id, email, name, left_empty: leftEmpty })),
      can_delete: m.status === 'suspended', why: m.status === 'suspended' ? null : 'not_suspended',
    };
  }

  /**
   * Deletes a suspended shop and everything it owns, in one transaction, after writing every row to a backup file
   * (secrets left out, sessions not kept); the change log and the request log keep their rows. Staff lists lose the
   * shop. A file that cannot be written deletes nothing; a second delete at the same moment waits and finds no shop.
   */
  async deleteShop(merchantId, { code, reason }, actor, ip = null) {
    const why = String(reason ?? '').trim();
    if (why.length < 3) throw new ShopAdminError(400, 'invalid_request', 'ต้องใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
    const conn = await this.pool.getConnection();
    let file = null;
    let fh = null;
    let result;
    try {
      await conn.beginTransaction();
      const [m] = await conn.query(`SELECT * FROM ${this.t.merchants} WHERE id = ? FOR UPDATE`, [merchantId]);
      if (!m) throw notFound('ไม่พบร้านค้า');
      if (m.status !== 'suspended') throw new ShopAdminError(409, 'not_suspended', 'ระงับร้านก่อนจึงจะลบได้');
      if (String(code ?? '').trim().toUpperCase() !== m.code) throw new ShopAdminError(400, 'wrong_code', 'รหัสร้านไม่ตรง');
      const money = await this.#money(conn, m.id);
      const at = new Date();
      const name = `${stamp(at)}-shop-${m.id}-${m.code}.json`;
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      fh = await fs.open(path.join(this.dir, name), 'wx', 0o600);
      file = path.join(this.dir, name);
      const head = { kind: 'shop', version: 1, at: at.toISOString(), actor: userActor(actor).label, reason: why, merchant: hide(m, ['webhook_secret_enc']) };
      await fh.write(`${JSON.stringify(head).slice(0, -1)},"tables":{`);
      const counts = {};
      const keys = new Map(); // table -> the keys of the rows in the backup: exactly those are deleted
      const owned = this.#owned();
      for (const [i, o] of owned.entries()) {
        await fh.write(`${i ? ',' : ''}${JSON.stringify(o.key)}:[`);
        const mine = [];
        for (let last; ;) {
          const rows = await conn.query(`SELECT * FROM ${o.table} WHERE merchant_id = ?${last === undefined ? '' : ` AND ${o.order} > ?`}
            ORDER BY ${o.order} LIMIT ? FOR UPDATE`, [m.id, ...(last === undefined ? [] : [last]), this.batch]);
          if (rows.length) await fh.write(`${mine.length ? ',' : ''}${rows.map((r) => JSON.stringify(hide(r, o.secrets ?? []))).join(',')}`);
          mine.push(...rows.map((r) => r[o.order]));
          if (rows.length < this.batch) break;
          last = rows[rows.length - 1][o.order];
        }
        await fh.write(']');
        keys.set(o, mine);
        counts[o.count] = mine.length;
      }
      await fh.write('}}\n');
      await fh.sync();
      await fh.close();
      fh = null;
      const people = (await conn.query(`SELECT id FROM ${this.t.users} WHERE merchant_id = ?`, [m.id])).map((u) => u.id);
      if (people.length) await conn.query(`DELETE FROM ${this.t.sessions} WHERE user_id IN (${people.map(() => '?').join(', ')})`, people);
      // rows that reached the shop after they were read (a message from its group) stay: the sweep gives them no shop
      for (const o of owned) {
        const mine = keys.get(o);
        let gone = 0;
        for (let at = 0; at < mine.length; at += this.batch) {
          const part = mine.slice(at, at + this.batch);
          const res = await conn.query(`DELETE FROM ${o.table} WHERE merchant_id = ? AND ${o.order} IN (${part.map(() => '?').join(', ')})`, [m.id, ...part]);
          gone += res.affectedRows;
        }
        if (gone !== mine.length) throw new Error(`${o.key}: deleted ${gone}, backed up ${mine.length}`);
      }
      const staff = await this.#staffWith(conn, m.id, ' FOR UPDATE');
      for (const u of staff) await conn.query(`UPDATE ${this.t.users} SET merchant_ids = ? WHERE id = ?`, [JSON.stringify(u.after), u.id]);
      await conn.query(`DELETE FROM ${this.t.merchants} WHERE id = ?`, [m.id]);
      await conn.commit();
      result = { merchant: { id: m.id, code: m.code, name: m.name }, backup: name, counts, money, staff };
    } catch (err) {
      await conn.rollback().catch(() => {});
      await fh?.close().catch(() => {});
      if (file) await fs.unlink(file).catch(() => {}); // nothing was deleted: no backup of it either
      throw err;
    } finally {
      conn.release();
    }
    this.merchants.invalidate(); // its groups are no shop's now: their money is unrouted
    await this.audit?.record({
      actor: userActor(actor), merchantId: result.merchant.id, action: 'merchant.delete', target: result.merchant.code, ip, reason: why,
      details: { name: result.merchant.name, counts: result.counts, money: result.money, backup: result.backup, staff: result.staff.map((u) => u.email) },
    });
    for (const u of result.staff) {
      await this.audit?.record({ actor: userActor(actor), merchantId: null, action: 'user.update', target: u.email, ip, changes: { merchant_ids: [u.before, u.after] } });
    }
    this.log.info({ merchantId: result.merchant.id, counts: result.counts }, 'shop deleted');
    this.#later('shop delete', () => this.sweepDeleted(result.merchant.id));
    return { backup: result.backup, counts: result.counts, money: result.money, staff: result.staff.map(({ id, email, name, left_empty: l }) => ({ id, email, name, left_empty: l })) };
  }

  /**
   * After a delete: payments and unread messages the bot stored with the deleted shop's id, from the group cache it
   * had before, belong to no shop (they show as payments without a shop). Returns how many payments.
   */
  async sweepDeleted(merchantId) {
    const res = await this.pool.query(`UPDATE ${this.t.tx} SET merchant_id = NULL, account_id = NULL, fee = NULL WHERE merchant_id = ?`, [merchantId]);
    await this.pool.query(`UPDATE ${this.t.unparsed} SET merchant_id = NULL, account_id = NULL WHERE merchant_id = ?`, [merchantId]);
    if (res.affectedRows) {
      await this.audit?.record({ merchantId, action: 'merchant.delete_sweep', details: { payments: res.affectedRows } });
      this.log.info({ merchantId, payments: res.affectedRows }, 'payments of a deleted shop made unrouted');
    }
    return res.affectedRows;
  }

  // ---------- backups ----------

  /** The backups folder: deleted shops and moved accounts, newest first. */
  async listBackups() {
    let names;
    try {
      names = await fs.readdir(this.dir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const name of names.filter((n) => BACKUP_NAME.test(n))) {
      const st = await fs.stat(path.join(this.dir, name));
      out.push({ name, kind: name.includes('-move-account-') ? 'move' : 'shop', size: st.size, at: st.mtime.toISOString() });
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));
  }

  /** The path of a backup by its name (only names this class writes, only inside the folder); null otherwise. */
  backupFile(name) {
    return typeof name === 'string' && BACKUP_NAME.test(name) ? path.join(this.dir, name) : null;
  }
}

/** A row without the values of its secret columns (null stays null). */
function hide(row, secrets) {
  const out = { ...row };
  for (const k of secrets) if (out[k] != null) out[k] = '(removed)';
  return out;
}
