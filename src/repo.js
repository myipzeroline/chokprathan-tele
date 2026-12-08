import { toDbTime } from './time.js';
import { feeOf } from './fees.js';

const TX_INSERT_COLUMNS = 'trx_id, apv, amount, currency, payer_name, payer_account, method, merchant, '
  + 'paid_at, received_at, source, tg_chat_id, tg_message_id, raw_text, merchant_id, account_id, review_flag, bank';

const placeholders = (rows, width) => {
  const one = `(${Array(width).fill('?').join(',')})`;
  return rows.map(() => one).join(',');
};
const chatIdParam = (v) => (v == null ? null : Number(v)); // Telegram ids fit in 2^53

export class Repo {
  constructor(pool, { tables, tzOffsetMinutes }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
  }

  #db(date) {
    return date ? toDbTime(date, this.tz) : null;
  }

  async ping() {
    await this.pool.query('SELECT 1');
  }

  /**
   * One transaction, one round-trip per table. INSERT IGNORE + UNIQUE keys make it idempotent,
   * RETURNING (MariaDB >= 10.5) tells us exactly which rows are new.
   */
  async writeBatch(txRows, unparsedRows) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      let insertedTx = [];
      if (txRows.length) {
        const params = [];
        for (const r of txRows) {
          params.push(r.trxId, r.apv, r.amount, r.currency, r.payerName, r.payerAccount, r.method, r.merchant,
            this.#db(r.paidAt), this.#db(r.receivedAt), r.source, chatIdParam(r.tgChatId), r.tgMessageId, r.rawText,
            r.merchantId ?? null, r.accountId ?? null, r.reviewFlag ?? null, r.bank ?? 'ABA');
        }
        insertedTx = await conn.query(
          `INSERT IGNORE INTO ${this.t.tx} (${TX_INSERT_COLUMNS}) VALUES ${placeholders(txRows, 18)} RETURNING id, trx_id`,
          params,
        );
        // each new payment of a shop keeps that shop's fee as it is now (later fee changes leave it alone)
        const ofShops = new Set(txRows.filter((r) => r.merchantId != null).map((r) => String(r.trxId)));
        const ids = [...insertedTx].filter((r) => ofShops.has(String(r.trx_id))).map((r) => r.id);
        if (ids.length) {
          await conn.query(
            `UPDATE ${this.t.tx} x JOIN ${this.t.merchants} m ON m.id = x.merchant_id SET x.fee = ${feeOf(this.t, 'x', 'm')}
              WHERE x.id IN (${ids.map(() => '?').join(',')})`,
            ids,
          );
        }
      }
      let insertedUnparsed = [];
      if (unparsedRows.length) {
        const params = [];
        for (const r of unparsedRows) {
          params.push(r.source, r.sourceKey, chatIdParam(r.tgChatId), r.tgMessageId, r.rawText, this.#db(r.receivedAt),
            r.merchantId ?? null, r.accountId ?? null, r.bank ?? 'ABA');
        }
        insertedUnparsed = await conn.query(
          `INSERT IGNORE INTO ${this.t.unparsed} (source, source_key, tg_chat_id, tg_message_id, raw_text, received_at, merchant_id, account_id, bank)
           VALUES ${placeholders(unparsedRows, 9)} RETURNING source_key`,
          params,
        );
      }
      await conn.commit();
      return { insertedTx: [...insertedTx], insertedUnparsed: [...insertedUnparsed] };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  /** Highest Telegram message id stored for a chat (resume point for backfill). */
  async maxTelegramMessageId(chatId) {
    const id = chatIdParam(chatId);
    const [a] = await this.pool.query(`SELECT MAX(tg_message_id) AS m FROM ${this.t.tx} WHERE tg_chat_id = ?`, [id]);
    const [b] = await this.pool.query(`SELECT MAX(tg_message_id) AS m FROM ${this.t.unparsed} WHERE tg_chat_id = ?`, [id]);
    return Math.max(a.m ?? 0, b.m ?? 0) || null;
  }
}
