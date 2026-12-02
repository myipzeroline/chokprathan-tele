import { toDbTime, dbTimeToIso } from './time.js';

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
   * An unlinked payment that landed on the wrong (or no) shop goes to the right account. onlyUnrouted: the caller
   * may only place payments that belong to no shop yet (taking one away from a shop needs shop rights).
   */
  async move(trxId, { merchantId, accountId, onlyUnrouted = false }) {
    const x = await this.#tx(trxId);
    if (onlyUnrouted && x.merchant_id != null) throw new TxAdminError(403, 'forbidden', 'ย้ายได้เฉพาะเงินที่ยังไม่ระบุร้าน');
    if (x.intent_id != null) throw new TxAdminError(409, 'linked', 'รายการนี้ผูกกับ order แล้ว ยกเลิกการผูกก่อน');
    const [a] = await this.pool.query(`SELECT id FROM ${this.t.accounts} WHERE id = ? AND merchant_id = ?`, [accountId, merchantId]);
    if (!a) throw new TxAdminError(404, 'account_not_found', 'ไม่พบบัญชีนี้ในร้านที่เลือก');
    const res = await this.pool.query(
      `UPDATE ${this.t.tx} SET merchant_id = ?, account_id = ? WHERE id = ? AND intent_id IS NULL${onlyUnrouted ? ' AND merchant_id IS NULL' : ''}`,
      [merchantId, accountId, x.id]);
    if (!res.affectedRows && onlyUnrouted) throw new TxAdminError(409, 'changed', 'รายการนี้เพิ่งถูกเปลี่ยน โหลดใหม่แล้วลองอีกครั้ง');
    if (!res.affectedRows) throw new TxAdminError(409, 'linked', 'รายการนี้ผูกกับ order แล้ว ยกเลิกการผูกก่อน');
    this.log.info({ trxId, from: x.merchant_id, to: merchantId, accountId }, 'payment moved');
    return {
      before: { merchant_id: x.merchant_id, account_id: x.account_id },
      after: { merchant_id: merchantId, account_id: accountId },
    };
  }
}
