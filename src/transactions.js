import { toDbTime, dbTimeToIso, dayRange } from './time.js';
import { feeOf } from './fees.js';

export class TxAdminError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Corrections on received payments that never touch what ABA reported (amount, Trx ID, payer, time):
 * marking a flagged payment as checked, and moving an unlinked payment to the shop/account it belongs to.
 */
export class TransactionAdmin {
  constructor({ pool, tables, tzOffsetMinutes, logger }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'tx-admin' });
  }

  async #tx(trxId, merchantId = undefined) {
    const [x] = await this.pool.query(`SELECT * FROM ${this.t.tx} WHERE trx_id = ?`, [trxId]);
    if (!x || (merchantId !== undefined && x.merchant_id !== merchantId)) {
      throw new TxAdminError(404, 'transaction_not_found', 'ไม่พบรายการนี้');
    }
    return x;
  }

  /** A flagged payment was checked by a person: it leaves the review list; the original flag stays. */
  async review(merchantId, trxId, userId, note) {
    const x = await this.#tx(trxId, merchantId);
    if (!x.review_flag) throw new TxAdminError(409, 'not_flagged', 'รายการนี้ไม่ได้อยู่ในรายการที่ต้องตรวจ');
    if (x.reviewed_at) throw new TxAdminError(409, 'already_reviewed', 'รายการนี้ตรวจแล้ว');
    const now = toDbTime(new Date(), this.tz);
    const res = await this.pool.query(
      `UPDATE ${this.t.tx} SET reviewed_at = ?, reviewed_by = ?, review_note = ? WHERE id = ? AND reviewed_at IS NULL`,
      [now, userId, note, x.id],
    );
    if (!res.affectedRows) throw new TxAdminError(409, 'already_reviewed', 'รายการนี้ตรวจแล้ว');
    return { trx_id: x.trx_id, review_flag: x.review_flag, reviewed_at: dbTimeToIso(now, this.tz), review_note: note };
  }

  /**
   * Fees for payments that have none (stored before fees existed), at each shop's rate now (its own, else the platform
   * default), received in [from, to] (local days), in one shop or all (merchantId null). recalc: every payment whose
   * fee differs from what the rate now gives is worked out again too (e.g. a shop that should not pay: rate 0, then
   * recalc). dryRun: only what it would change, per currency (count, fees before and after).
   */
  async backfillFees({ from, to, merchantId = null, dryRun = true, recalc = false }) {
    const r = dayRange(from, to);
    const fee = feeOf(this.t, 'x', 'm');
    const pick = recalc ? `NOT (x.fee <=> ${fee})` : 'x.fee IS NULL';
    const where = `${pick} AND x.received_at >= ? AND x.received_at < ?${merchantId != null ? ' AND x.merchant_id = ?' : ''}`;
    const params = [r.fromTs, r.toTs, ...(merchantId != null ? [merchantId] : [])];
    const sums = await this.pool.query(
      `SELECT x.currency, COUNT(*) AS n, SUM(x.fee) AS before_fee, SUM(${fee}) AS fee
         FROM ${this.t.tx} x JOIN ${this.t.merchants} m ON m.id = x.merchant_id
        WHERE ${where} GROUP BY x.currency ORDER BY x.currency DESC`,
      params,
    );
    const money = (v) => (v == null ? '0.00' : String(v));
    const currencies = sums.map((s) => ({ currency: s.currency, count: Number(s.n), fee_before: money(s.before_fee), fee: money(s.fee) }));
    const out = {
      range: { from: r.from, to: r.to }, merchant_id: merchantId, recalc, count: currencies.reduce((n, c) => n + c.count, 0), currencies,
    };
    if (dryRun) return out;
    const res = await this.pool.query(
      `UPDATE ${this.t.tx} x JOIN ${this.t.merchants} m ON m.id = x.merchant_id SET x.fee = ${fee} WHERE ${where}`,
      params,
    );
    this.log.info({ ...out.range, merchantId, recalc, updated: res.affectedRows }, 'fees worked out for earlier payments');
    return { ...out, updated: res.affectedRows };
  }

  /**
   * An unlinked payment that landed on the wrong (or no) shop goes to the right account. onlyUnrouted: the caller
   * may only place payments that belong to no shop yet (taking one away from a shop needs shop rights).
   */
  async move(trxId, { merchantId, accountId, onlyUnrouted = false }) {
    const x = await this.#tx(trxId);
    if (onlyUnrouted && x.merchant_id != null) throw new TxAdminError(403, 'forbidden', 'ย้ายได้เฉพาะเงินที่ยังไม่ระบุร้าน');
    if (x.intent_id != null) throw new TxAdminError(409, 'linked', 'รายการนี้ผูกกับ order แล้ว ยกเลิกการผูกก่อน');
    const [a] = await this.pool.query(`SELECT id, bank FROM ${this.t.accounts} WHERE id = ? AND merchant_id = ?`, [accountId, merchantId]);
    if (!a) throw new TxAdminError(404, 'account_not_found', 'ไม่พบบัญชีนี้ในร้านที่เลือก');
    // the money is in an account of the bank whose bot reported it: it can only belong to an account of that bank
    if (a.bank !== x.bank) throw new TxAdminError(409, 'wrong_bank', 'ย้ายได้เฉพาะไปบัญชีของธนาคารเดียวกับรายการนี้');
    // a payment that changes shop takes the new shop's fee as it is now; a move inside its shop keeps its fee
    // (the fee is set first, while merchant_id still holds the shop it comes from)
    const res = await this.pool.query(
      `UPDATE ${this.t.tx} x
          SET x.fee = IF(x.merchant_id <=> ?, x.fee, (SELECT ${feeOf(this.t, 'x', 'm')} FROM ${this.t.merchants} m WHERE m.id = ?)),
              x.merchant_id = ?, x.account_id = ?
        WHERE x.id = ? AND x.intent_id IS NULL${onlyUnrouted ? ' AND x.merchant_id IS NULL' : ''}`,
      [merchantId, merchantId, merchantId, accountId, x.id]);
    if (!res.affectedRows && onlyUnrouted) throw new TxAdminError(409, 'changed', 'รายการนี้เพิ่งถูกเปลี่ยน โหลดใหม่แล้วลองอีกครั้ง');
    if (!res.affectedRows) throw new TxAdminError(409, 'linked', 'รายการนี้ผูกกับ order แล้ว ยกเลิกการผูกก่อน');
    this.log.info({ trxId, from: x.merchant_id, to: merchantId, accountId }, 'payment moved');
    return {
      before: { merchant_id: x.merchant_id, account_id: x.account_id },
      after: { merchant_id: merchantId, account_id: accountId },
    };
  }
}
