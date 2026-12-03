import { dbTimeToIso, dayRange, DayRangeError } from './time.js';
import { searchSql } from './search.js';

/**
 * "Needs review": flagged (e.g. the notice names another shop), not marked reviewed, and not linked to an order —
 * linking it by hand, as the console suggests, settles it. One definition for the overview, filter and dashboard.
 */
const needsReview = (alias = '') => `${alias}review_flag IS NOT NULL AND ${alias}reviewed_at IS NULL AND ${alias}intent_id IS NULL`;

export { DayRangeError as ReportError };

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
    return dayRange(f, to ?? today);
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
      `SELECT SUM(intent_id IS NULL AND (review_flag IS NULL OR reviewed_at IS NOT NULL)) AS unlinked_today,
              SUM(${needsReview()}) AS flagged_today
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
  /**
   * Dashboard for a date range (default 30 days): per currency the payments received, matched to an order,
   * not matched and still to review; the outcome of the payment requests created in the range; a daily
   * matched / not-matched series; on the platform (merchantId null) the top 5 shops per currency.
   * Only payments that belong to a shop; currencies are never added together.
   */
  /**
   * Matched / not-matched money per currency, request outcomes, the daily series and (platform) the top shops.
   * daily and topShops are left out for people without report rights (the console route decides).
   */
  async dashboard({ merchantId = null, from, to, daily: withDaily = true, topShops = merchantId == null }) {
    const r = this.range(from, to);
    const s = this.#scope(merchantId);
    const inRange = `received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL${s.sql}`;
    const args = [r.fromTs, r.toTs, ...s.params];
    const open = needsReview();
    const money = await this.pool.query(
      `SELECT currency, COUNT(*) AS received_count, SUM(amount) AS received_total,
              SUM(intent_id IS NOT NULL) AS matched_count, SUM(IF(intent_id IS NOT NULL, amount, 0)) AS matched_total,
              SUM(intent_id IS NULL) AS unmatched_count, SUM(IF(intent_id IS NULL, amount, 0)) AS unmatched_total,
              SUM(${open}) AS review_count, SUM(IF(${open}, amount, 0)) AS review_total
         FROM ${this.t.tx} WHERE ${inRange}
        GROUP BY currency ORDER BY currency DESC`,
      args,
    );
    const [req] = await this.pool.query(
      `SELECT COUNT(*) AS created, SUM(status = 'paid') AS paid,
              SUM(status = 'pending' AND expires_at > NOW(3)) AS pending,
              SUM(status = 'expired' OR (status = 'pending' AND expires_at <= NOW(3))) AS expired,
              SUM(status = 'cancelled') AS cancelled
         FROM ${this.t.intents} WHERE created_at >= ? AND created_at < ?${s.sql}`,
      args,
    );
    const daily = !withDaily ? null : await this.pool.query(
      `SELECT DATE_FORMAT(received_at, '%Y-%m-%d') AS day, currency,
              SUM(intent_id IS NOT NULL) AS matched_count, SUM(IF(intent_id IS NOT NULL, amount, 0)) AS matched_total,
              SUM(intent_id IS NULL) AS unmatched_count, SUM(IF(intent_id IS NULL, amount, 0)) AS unmatched_total
         FROM ${this.t.tx} WHERE ${inRange}
        GROUP BY day, currency ORDER BY day, currency DESC`,
      args,
    );
    const n = (v) => Number(v ?? 0);
    const sum = (v) => (v == null ? '0.00' : String(v));
    const out = {
      range: { from: r.from, to: r.to },
      money: money.map((m) => ({
        currency: m.currency,
        received: { count: n(m.received_count), total: sum(m.received_total) },
        matched: { count: n(m.matched_count), total: sum(m.matched_total) },
        unmatched: { count: n(m.unmatched_count), total: sum(m.unmatched_total) },
        review: { count: n(m.review_count), total: sum(m.review_total) },
      })),
      requests: { created: n(req.created), paid: n(req.paid), pending: n(req.pending), expired: n(req.expired), cancelled: n(req.cancelled) },
      daily: daily?.map((d) => ({
        day: d.day, currency: d.currency,
        matched_count: n(d.matched_count), matched_total: sum(d.matched_total),
        unmatched_count: n(d.unmatched_count), unmatched_total: sum(d.unmatched_total),
      })),
    };
    if (topShops) {
      const shops = await this.pool.query(
        `SELECT x.merchant_id, m.name, x.currency, COUNT(*) AS count, SUM(x.amount) AS total
           FROM ${this.t.tx} x JOIN ${this.t.merchants} m ON m.id = x.merchant_id
          WHERE x.received_at >= ? AND x.received_at < ?
          GROUP BY x.merchant_id, x.currency ORDER BY SUM(x.amount) DESC, m.name`,
        [r.fromTs, r.toTs],
      );
      const kept = new Map();
      out.top_shops = shops.filter((x) => {
        const k = (kept.get(x.currency) ?? 0) + 1;
        kept.set(x.currency, k);
        return k <= 5;
      }).map((x) => ({ merchant_id: x.merchant_id, name: x.name, currency: x.currency, count: n(x.count), total: sum(x.total) }));
    }
    return out;
  }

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

  /** Filters shared by the received-payments list, its pages and its CSV export. */
  #txWhere({ merchantId = null, accountId = null, from = null, to = null, status = 'all', unrouted = false, q = null }) {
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
    if (status === 'unlinked') where.push('x.intent_id IS NULL AND (x.review_flag IS NULL OR x.reviewed_at IS NOT NULL)');
    if (status === 'flagged') where.push(needsReview('x.'));
    if (status === 'reviewed') where.push('x.reviewed_at IS NOT NULL');
    // Trx ID, payer, the order it paid, or an exact amount
    const search = searchSql(q, { ascii: ['x.trx_id'], text: ['x.payer_name', 'x.payer_account', 'x.claimed_ref'], amounts: ['x.amount'] });
    if (search) {
      where.push(search.sql);
      params.push(...search.params);
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
  }

  /** Received payments, newest first (filters as in #txWhere). */
  async transactions({ limit = 50, offset = 0, ...filters } = {}) {
    const w = this.#txWhere(filters);
    const rows = await this.pool.query(
      `SELECT x.id, x.trx_id, x.apv, x.amount, x.currency, x.payer_name, x.payer_account, x.method, x.merchant AS notice_name,
              x.received_at, x.paid_at, x.merchant_id, m.name AS merchant_name, x.account_id, a.label AS account_label,
              x.claimed_ref, x.intent_id, x.review_flag, x.reviewed_at, x.review_note, x.tg_chat_id,
              i.public_id AS order_id, i.currency AS order_currency, i.amount AS order_amount, i.pay_amount AS order_pay_amount,
              i.created_at AS order_created_at, i.customer_ref
         FROM ${this.t.tx} x
         LEFT JOIN ${this.t.merchants} m ON m.id = x.merchant_id
         LEFT JOIN ${this.t.accounts} a ON a.id = x.account_id
         LEFT JOIN ${this.t.intents} i ON i.id = x.intent_id
        ${w.sql}
        ORDER BY x.received_at DESC, x.id DESC LIMIT ? OFFSET ?`,
      [...w.params, limit, offset],
    );
    return rows.map((x) => ({
      ...x,
      tg_chat_id: x.tg_chat_id != null ? String(x.tg_chat_id) : null,
      received_at: dbTimeToIso(x.received_at, this.tz),
      paid_at: dbTimeToIso(x.paid_at, this.tz),
      reviewed_at: dbTimeToIso(x.reviewed_at, this.tz),
      order_created_at: dbTimeToIso(x.order_created_at, this.tz),
    }));
  }

  /** One page (1-based) of received payments and how many there are in all with these filters. */
  async transactionPage({ page = 1, pageSize = 50, ...filters } = {}) {
    const w = this.#txWhere(filters);
    const [{ n }] = await this.pool.query(`SELECT COUNT(*) AS n FROM ${this.t.tx} x ${w.sql}`, w.params);
    const rows = await this.transactions({ ...filters, limit: pageSize, offset: (page - 1) * pageSize });
    return { rows, total: Number(n) };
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
