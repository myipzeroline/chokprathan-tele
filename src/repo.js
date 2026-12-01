import { toDbTime, dbTimeToIso } from './time.js';

const TX_COLUMNS = 'id, trx_id, apv, amount, currency, payer_name, payer_account, method, merchant, '
  + 'paid_at, received_at, source, claimed_at, claimed_ref, raw_text, created_at';
const TX_INSERT_COLUMNS = 'trx_id, apv, amount, currency, payer_name, payer_account, method, merchant, '
  + 'paid_at, received_at, source, tg_chat_id, tg_message_id, raw_text';
const ER_DUP_ENTRY = 1062;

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

  toApi = (row) => ({
    id: row.id,
    trx_id: row.trx_id,
    apv: row.apv,
    amount: row.amount,
    currency: row.currency,
    payer_name: row.payer_name,
    payer_account: row.payer_account,
    method: row.method,
    merchant: row.merchant,
    paid_at: dbTimeToIso(row.paid_at, this.tz),
    received_at: dbTimeToIso(row.received_at, this.tz),
    source: row.source,
    claimed: row.claimed_at != null,
    claimed_at: dbTimeToIso(row.claimed_at, this.tz),
    claimed_ref: row.claimed_ref,
    raw_text: row.raw_text,
    created_at: dbTimeToIso(row.created_at, this.tz),
  });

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
            this.#db(r.paidAt), this.#db(r.receivedAt), r.source, chatIdParam(r.tgChatId), r.tgMessageId, r.rawText);
        }
        insertedTx = await conn.query(
          `INSERT IGNORE INTO ${this.t.tx} (${TX_INSERT_COLUMNS}) VALUES ${placeholders(txRows, 14)} RETURNING id, trx_id`,
          params,
        );
      }
      let insertedUnparsed = [];
      if (unparsedRows.length) {
        const params = [];
        for (const r of unparsedRows) {
          params.push(r.source, r.sourceKey, chatIdParam(r.tgChatId), r.tgMessageId, r.rawText, this.#db(r.receivedAt));
        }
        insertedUnparsed = await conn.query(
          `INSERT IGNORE INTO ${this.t.unparsed} (source, source_key, tg_chat_id, tg_message_id, raw_text, received_at)
           VALUES ${placeholders(unparsedRows, 6)} RETURNING source_key`,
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

  /** Cursor feed: rows with id > afterId in ascending id order (no duplicates, no gaps). */
  async list({ afterId = 0, limit = 100, currency = null, status = 'all', since = null, order = 'asc' }) {
    const where = ['id > ?'];
    const params = [afterId];
    if (currency) {
      where.push('currency = ?');
      params.push(currency);
    }
    if (status === 'unclaimed') where.push('claimed_at IS NULL');
    if (status === 'claimed') where.push('claimed_at IS NOT NULL');
    if (since) {
      where.push('received_at >= ?');
      params.push(this.#db(since));
    }
    params.push(limit);
    const rows = await this.pool.query(
      `SELECT ${TX_COLUMNS} FROM ${this.t.tx} WHERE ${where.join(' AND ')} ORDER BY id ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?`,
      params,
    );
    return rows.map(this.toApi);
  }

  async #one(where, value) {
    const rows = await this.pool.query(`SELECT ${TX_COLUMNS} FROM ${this.t.tx} WHERE ${where} = ? LIMIT 1`, [value]);
    return rows.length ? this.toApi(rows[0]) : null;
  }

  getById(id) {
    return this.#one('id', id);
  }

  getByTrxId(trxId) {
    return this.#one('trx_id', trxId);
  }

  getByClaimRef(ref) {
    return this.#one('claimed_ref', ref);
  }

  /**
   * Atomically marks ONE unclaimed transaction as used by `ref` (e.g. your order id), so the same
   * payment can never be accepted twice — even with concurrent requests or several API servers.
   * Retrying with the same ref is idempotent (returns the transaction it already got).
   *
   * @returns {Promise<{status: 'claimed'|'conflict'|'ref_conflict'|'not_found', already?: boolean, row?: object}>}
   */
  async claim({ trxId = null, amount = null, currency = null, since = null, ref }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const prev = await this.getByClaimRef(ref);
      if (prev) {
        const same = trxId ? prev.trx_id === trxId : prev.amount === amount && prev.currency === currency;
        return same ? { status: 'claimed', already: true, row: prev } : { status: 'ref_conflict', row: prev };
      }

      let res;
      try {
        // id = LAST_INSERT_ID(id) hands the claimed row id back in the OK packet (no second lookup race).
        res = trxId
          ? await this.pool.query(
            `UPDATE ${this.t.tx} SET claimed_at = NOW(3), claimed_ref = ?, id = LAST_INSERT_ID(id)
             WHERE trx_id = ? AND claimed_at IS NULL`,
            [ref, trxId],
          )
          : await this.pool.query(
            `UPDATE ${this.t.tx} SET claimed_at = NOW(3), claimed_ref = ?, id = LAST_INSERT_ID(id)
             WHERE claimed_at IS NULL AND currency = ? AND amount = ? AND received_at >= ?
             ORDER BY id LIMIT 1`,
            [ref, currency, amount, this.#db(since)],
          );
      } catch (err) {
        if (err.errno === ER_DUP_ENTRY) continue; // same ref claimed concurrently -> re-check above
        throw err;
      }

      if (res.affectedRows === 1) return { status: 'claimed', already: false, row: await this.getById(res.insertId) };
      if (!trxId) return { status: 'not_found' };
      const row = await this.getByTrxId(trxId);
      return row ? { status: 'conflict', row } : { status: 'not_found' };
    }
    throw new Error('claim: could not resolve concurrent use of the same ref');
  }

  /** Highest Telegram message id stored for a chat (resume point for backfill). */
  async maxTelegramMessageId(chatId) {
    const id = chatIdParam(chatId);
    const [a] = await this.pool.query(`SELECT MAX(tg_message_id) AS m FROM ${this.t.tx} WHERE tg_chat_id = ?`, [id]);
    const [b] = await this.pool.query(`SELECT MAX(tg_message_id) AS m FROM ${this.t.unparsed} WHERE tg_chat_id = ?`, [id]);
    return Math.max(a.m ?? 0, b.m ?? 0) || null;
  }
}
