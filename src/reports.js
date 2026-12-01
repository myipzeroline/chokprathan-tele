import { dbTimeToIso } from './time.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
    this.code = 'invalid_request';
  }
}

/** Read models for the console: overviews, daily reports, transaction lists and CSV export. merchantId null = all. */
export class Reports {
  constructor({ pool, tables, tzOffsetMinutes }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
  }

  /** [from, to) as DATETIME strings in the DB timezone; defaults to the last 30 days, max 366 days. */
  range(from, to) {
    const today = new Date(Date.now() + this.tz * 60_000).toISOString().slice(0, 10);
    const f = from ?? new Date(Date.parse(`${today}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
    const tDay = to ?? today;
    if (!DAY_RE.test(f) || !DAY_RE.test(tDay)) throw new ReportError('วันที่ต้องเป็นรูปแบบ YYYY-MM-DD');
    const days = (Date.parse(`${tDay}T00:00:00Z`) - Date.parse(`${f}T00:00:00Z`)) / 86_400_000;
    if (!(days >= 0) || days > 366) throw new ReportError('ช่วงวันที่ไม่ถูกต้อง (สูงสุด 366 วัน)');
    const end = new Date(Date.parse(`${tDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return { from: f, to: tDay, fromTs: `${f} 00:00:00.000`, toTs: `${end} 00:00:00.000` };
  }

  #scope(merchantId, column = 'merchant_id') {
    return merchantId == null ? { sql: '', params: [] } : { sql: ` AND ${column} = ?`, params: [merchantId] };
  }

  async summary(merchantId = null) {
    const s = this.#scope(merchantId);
    const money = await this.pool.query(
      `SELECT currency,
              SUM(received_at >= CURDATE()) AS today_count,
              SUM(IF(received_at >= CURDATE(), amount, 0)) AS today_total,
              SUM(received_at >= CURDATE() - INTERVAL 6 DAY) AS week_count,
              SUM(IF(received_at >= CURDATE() - INTERVAL 6 DAY, amount, 0)) AS week_total,
              COUNT(*) AS month_count,
              SUM(amount) AS month_total
         FROM ${this.t.tx}
        WHERE received_at >= CURDATE() - INTERVAL 29 DAY AND merchant_id IS NOT NULL${s.sql}
        GROUP BY currency ORDER BY currency DESC`,
      s.params,
    );
    const [req] = await this.pool.query(
      `SELECT SUM(status = 'pending' AND expires_at > NOW(3)) AS pending,
              SUM(status = 'paid' AND paid_at >= CURDATE()) AS paid_today,
              SUM(created_at >= CURDATE()) AS created_today
         FROM ${this.t.intents} WHERE created_at >= CURDATE() - INTERVAL 1 DAY${s.sql}`,
      s.params,
    );
    const [open] = await this.pool.query(
      `SELECT SUM(intent_id IS NULL AND review_flag IS NULL) AS unlinked_today,
              SUM(review_flag IS NOT NULL) AS flagged_today
         FROM ${this.t.tx} WHERE received_at >= CURDATE() AND merchant_id IS NOT NULL${s.sql}`,
      s.params,
    );
    const out = {
      money: money.map((r) => ({
        currency: r.currency,
        today: { count: Number(r.today_count), total: r.today_total },
        week: { count: Number(r.week_count), total: r.week_total },
        month: { count: Number(r.month_count), total: r.month_total },
      })),
      requests: { pending: Number(req.pending ?? 0), paid_today: Number(req.paid_today ?? 0), created_today: Number(req.created_today ?? 0) },
      unlinked_today: Number(open.unlinked_today ?? 0),
      flagged_today: Number(open.flagged_today ?? 0),
    };
    if (merchantId == null) {
      const [u] = await this.pool.query(
        `SELECT COUNT(*) AS n FROM ${this.t.tx} WHERE merchant_id IS NULL AND received_at >= CURDATE() - INTERVAL 29 DAY`);
      out.unrouted_month = Number(u.n);
    }
    return out;
  }

  /** Superadmin: totals per merchant for a date range. */
  async byMerchant({ from, to }) {
    const r = this.range(from, to);
    const rows = await this.pool.query(
      `SELECT m.id AS merchant_id, m.name, m.code, m.status, x.currency,
              COUNT(x.id) AS count, COALESCE(SUM(x.amount), 0) AS total,
              COALESCE(SUM(x.intent_id IS NOT NULL), 0) AS linked_count,
              COALESCE(SUM(IF(x.intent_id IS NOT NULL, x.amount, 0)), 0) AS linked_total
         FROM ${this.t.merchants} m
         LEFT JOIN ${this.t.tx} x ON x.merchant_id = m.id AND x.received_at >= ? AND x.received_at < ?
        GROUP BY m.id, x.currency ORDER BY m.name, x.currency DESC`,
      [r.fromTs, r.toTs],
    );
    return { range: { from: r.from, to: r.to }, rows: rows.map((x) => ({ ...x, count: Number(x.count), linked_count: Number(x.linked_count) })) };
  }

  /** Per day x account x currency. */
  async daily({ merchantId = null, from, to }) {
    const r = this.range(from, to);
    const s = this.#scope(merchantId, 'x.merchant_id');
    const rows = await this.pool.query(
      `SELECT DATE_FORMAT(x.received_at, '%Y-%m-%d') AS day, x.merchant_id, m.name AS merchant_name, x.account_id,
              a.label AS account_label, x.currency, COUNT(*) AS count, SUM(x.amount) AS total,
              SUM(x.intent_id IS NOT NULL) AS linked_count, SUM(IF(x.intent_id IS NOT NULL, x.amount, 0)) AS linked_total
         FROM ${this.t.tx} x
         JOIN ${this.t.merchants} m ON m.id = x.merchant_id
         LEFT JOIN ${this.t.accounts} a ON a.id = x.account_id
        WHERE x.received_at >= ? AND x.received_at < ?${s.sql}
        GROUP BY day, x.merchant_id, x.account_id, x.currency
        ORDER BY day DESC, m.name, a.label, x.currency DESC`,
      [r.fromTs, r.toTs, ...s.params],
    );
    return { range: { from: r.from, to: r.to }, rows: rows.map((x) => ({ ...x, count: Number(x.count), linked_count: Number(x.linked_count) })) };
  }

  async transactions({ merchantId = null, accountId = null, from = null, to = null, status = 'all', beforeId = null, limit = 50, unrouted = false }) {
    const where = [];
    const params = [];
    if (unrouted) where.push('x.merchant_id IS NULL');
    else if (merchantId != null) {
      where.push('x.merchant_id = ?');
      params.push(merchantId);
    }
    if (accountId) {
      where.push('x.account_id = ?');
      params.push(accountId);
    }
    if (from || to) {
      const r = this.range(from ?? to, to ?? from);
      where.push('x.received_at >= ? AND x.received_at < ?');
      params.push(r.fromTs, r.toTs);
    }
    if (status === 'linked') where.push('x.intent_id IS NOT NULL');
    if (status === 'unlinked') where.push('x.intent_id IS NULL AND x.review_flag IS NULL');
    if (status === 'flagged') where.push('x.review_flag IS NOT NULL');
    if (beforeId) {
      where.push('x.id < ?');
      params.push(beforeId);
    }
    params.push(limit);
    const rows = await this.pool.query(
      `SELECT x.id, x.trx_id, x.apv, x.amount, x.currency, x.payer_name, x.payer_account, x.method, x.merchant AS notice_name,
              x.received_at, x.paid_at, x.merchant_id, m.name AS merchant_name, x.account_id, a.label AS account_label,
              x.claimed_ref, x.intent_id, x.review_flag, x.tg_chat_id
         FROM ${this.t.tx} x
         LEFT JOIN ${this.t.merchants} m ON m.id = x.merchant_id
         LEFT JOIN ${this.t.accounts} a ON a.id = x.account_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY x.id DESC LIMIT ?`,
      params,
    );
    return rows.map((x) => ({
      ...x,
      tg_chat_id: x.tg_chat_id != null ? String(x.tg_chat_id) : null,
      received_at: dbTimeToIso(x.received_at, this.tz),
      paid_at: dbTimeToIso(x.paid_at, this.tz),
    }));
  }

  /** RFC 4180 CSV; cells that a spreadsheet would run as a formula are neutralised. */
  static csv(rows, columns) {
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.map(([, label]) => cell(label)).join(',')];
    for (const r of rows) lines.push(columns.map(([key]) => cell(r[key])).join(','));
    return `﻿${lines.join('\r\n')}\r\n`;
  }
}
