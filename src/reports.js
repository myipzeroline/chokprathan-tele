import { dbTimeToIso, dayRange, DayRangeError } from './time.js';
import { searchSql } from './search.js';
import { defaultRateSql } from './fees.js';

/**
 * "Needs review": flagged (e.g. the notice names another shop), not marked reviewed, and not linked to an order —
 * linking it by hand, as the console suggests, settles it. One definition for the overview, filter and dashboard.
 */
const needsReview = (alias = '') => `${alias}review_flag IS NOT NULL AND ${alias}reviewed_at IS NULL AND ${alias}intent_id IS NULL`;

/** Received money in one SELECT: all, matched to an order, not matched (x: the payments table's alias in a join). */
const receivedSql = (x = '') => `COUNT(*) AS received_count, SUM(${x}amount) AS received_total,
  SUM(${x}intent_id IS NOT NULL) AS matched_count, SUM(IF(${x}intent_id IS NOT NULL, ${x}amount, 0)) AS matched_total,
  SUM(${x}intent_id IS NULL) AS unmatched_count, SUM(IF(${x}intent_id IS NULL, ${x}amount, 0)) AS unmatched_total`;
const RECEIVED_SQL = receivedSql();
/** The platform fees of those payments, split the same way (superadmin only: the caller asks for them). */
const FEES_SQL = `, SUM(fee) AS received_fee, SUM(IF(intent_id IS NOT NULL, fee, 0)) AS matched_fee,
  SUM(IF(intent_id IS NULL, fee, 0)) AS unmatched_fee`;
const sumOf = (v) => (v == null ? '0.00' : String(v));
/** received / matched / unmatched as { count, total } and, withFees, the fee of each. */
const receivedOf = (row, withFees = false) => {
  const part = (k) => ({
    count: Number(row?.[`${k}_count`] ?? 0), total: sumOf(row?.[`${k}_total`]), ...(withFees ? { fee: sumOf(row?.[`${k}_fee`]) } : {}),
  });
  return { received: part('received'), matched: part('matched'), unmatched: part('unmatched') };
};
const requestsOf = (row) => ({ created: Number(row?.created ?? 0), paid: Number(row?.paid ?? 0) });
/** Amount ranges of the Amounts report, per currency (the last range is open). */
const AMOUNT_EDGES = { USD: [0, 5, 10, 20, 50, 100, 500, 1000], KHR: [0, 10_000, 20_000, 50_000, 100_000, 500_000, 1_000_000] };

export { DayRangeError as ReportError };

/**
 * Read models for the console: overviews, daily reports, transaction lists and CSV export. merchantId null = all;
 * shops (a platform staff member's list of shop ids, null = every shop) keeps the all-shops views to those shops.
 */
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

  /** The shop condition: one shop, the shops of a list (none when it is empty), both, or neither (every shop). */
  #scope(merchantId, column = 'merchant_id', shops = null) {
    const parts = [];
    const params = [];
    if (merchantId != null) {
      parts.push(`${column} = ?`);
      params.push(merchantId);
    }
    if (shops != null) {
      parts.push(shops.length ? `${column} IN (${shops.map(() => '?').join(', ')})` : 'FALSE');
      params.push(...shops);
    }
    return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
  }

  async summary(merchantId = null, { shops = null } = {}) {
    const s = this.#scope(merchantId, 'merchant_id', shops);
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
    // money in groups no account owns belongs to no shop: only for those who see every shop
    if (merchantId == null && shops == null) {
      const [u] = await this.pool.query(
        `SELECT COUNT(*) AS n FROM ${this.t.tx} WHERE merchant_id IS NULL AND received_at >= CURDATE() - INTERVAL 29 DAY`);
      out.unrouted_month = Number(u.n);
    }
    return out;
  }

  /** The platform: totals per merchant for a date range (shops: only those). */
  async byMerchant({ from, to, shops = null }) {
    const r = this.range(from, to);
    const s = this.#scope(null, 'm.id', shops);
    const rows = await this.pool.query(
      `SELECT m.id AS merchant_id, m.name, m.code, m.status, x.currency,
              COUNT(x.id) AS count, COALESCE(SUM(x.amount), 0) AS total,
              COALESCE(SUM(x.intent_id IS NOT NULL), 0) AS linked_count,
              COALESCE(SUM(IF(x.intent_id IS NOT NULL, x.amount, 0)), 0) AS linked_total
         FROM ${this.t.merchants} m
         LEFT JOIN ${this.t.tx} x ON x.merchant_id = m.id AND x.received_at >= ? AND x.received_at < ?
        WHERE TRUE${s.sql}
        GROUP BY m.id, x.currency ORDER BY m.name, x.currency DESC`,
      [r.fromTs, r.toTs, ...s.params],
    );
    return { range: { from: r.from, to: r.to }, rows: rows.map((x) => ({ ...x, count: Number(x.count), linked_count: Number(x.linked_count) })) };
  }

  /**
   * Dashboard for a date range (default 30 days): per currency the payments received, matched to an order,
   * not matched and still to review; the outcome of the payment requests created in the range; a daily
   * matched / not-matched series; on the platform (merchantId null) the top 5 shops per currency.
   * Only payments that belong to a shop; currencies are never added together. daily and topShops are left out
   * for people without report rights (the console route decides). withFees: the platform fees of received,
   * matched and not matched money, and each currency's fees of today and yesterday (the superadmin only).
   * With the daily series, for the chart's 7-day averages: a single day comes by the hour (`hourly`: the last 24
   * hours when it is today, else its hours 00–23, plus the 7 days before them), a longer range with `daily_prior`
   * (the same rows as `daily` for the 7 days before `from`).
   * A shop's dashboard also lists its bank accounts (`accounts`) and, in each currency, the same money per account
   * with its requests and its latest payment (`money[].accounts`, see #accountRows); the rows add up to the entry.
   */
  async dashboard({ merchantId = null, shops = null, from, to, daily: withDaily = true, topShops = merchantId == null, withFees = false }) {
    const r = this.range(from, to);
    const s = this.#scope(merchantId, 'merchant_id', shops);
    const inRange = `received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL${s.sql}`;
    const args = [r.fromTs, r.toTs, ...s.params];
    const open = needsReview();
    // matched / not matched per time key (DATE_FORMAT of the local received_at) and currency
    const series = (fmt, key, bounds) => this.pool.query(
      `SELECT DATE_FORMAT(received_at, '${fmt}') AS ${key}, currency,
              SUM(intent_id IS NOT NULL) AS matched_count, SUM(IF(intent_id IS NOT NULL, amount, 0)) AS matched_total,
              SUM(intent_id IS NULL) AS unmatched_count, SUM(IF(intent_id IS NULL, amount, 0)) AS unmatched_total
         FROM ${this.t.tx} WHERE ${inRange}
        GROUP BY ${key}, currency ORDER BY ${key}, currency DESC`,
      [...bounds, ...s.params],
    );
    // local wall time as UTC ms -> 'YYYY-MM-DD HH'
    const hourOf = (ms) => new Date(ms).toISOString().slice(0, 13).replace('T', ' ');
    const HOUR = 3_600_000;
    let start = null;
    let extra = null;
    if (withDaily && r.from === r.to) {
      const now = Date.now() + this.tz * 60_000;
      const today = new Date(now).toISOString().slice(0, 10);
      const startMs = r.to === today ? Math.floor(now / HOUR) * HOUR - 23 * HOUR : Date.parse(`${r.from}T00:00:00Z`);
      start = hourOf(startMs);
      extra = series('%Y-%m-%d %H', 'hour', [`${hourOf(startMs - 7 * 24 * HOUR)}:00:00.000`, `${hourOf(startMs + 24 * HOUR)}:00:00.000`]);
    } else if (withDaily) {
      const before = new Date(Date.parse(`${r.from}T00:00:00Z`) - 7 * 24 * HOUR).toISOString().slice(0, 10);
      extra = series('%Y-%m-%d', 'day', [`${before} 00:00:00.000`, r.fromTs]);
    }
    const [money, [req], daily, days, more] = await Promise.all([this.pool.query(
      `SELECT currency, ${RECEIVED_SQL}${withFees ? FEES_SQL : ''},
              SUM(${open}) AS review_count, SUM(IF(${open}, amount, 0)) AS review_total, MAX(id) AS last_id
         FROM ${this.t.tx} WHERE ${inRange}
        GROUP BY currency ORDER BY currency DESC`,
      args,
    ), this.pool.query(
      `SELECT COUNT(*) AS created, SUM(status = 'paid') AS paid,
              SUM(status = 'pending' AND expires_at > NOW(3)) AS pending,
              SUM(status = 'expired' OR (status = 'pending' AND expires_at <= NOW(3))) AS expired,
              SUM(status = 'cancelled') AS cancelled
         FROM ${this.t.intents} WHERE created_at >= ? AND created_at < ?${s.sql}`,
      args,
    ), withDaily ? series('%Y-%m-%d', 'day', [r.fromTs, r.toTs]) : null, withFees ? this.#feeDays(merchantId, shops) : null, extra]);
    // a shop: its accounts, and per account and currency the money and requests of the range; the join leaves a
    // payment (or request) whose account is missing or another shop's without one, so those add up in one row.
    // Asked after the queries above, so a dashboard never holds more pool connections at once than those need; only
    // payments the tiles counted (up to their last id), so one landing in between waits for the next refresh.
    const ownAccount = (alias) => `LEFT JOIN ${this.t.accounts} a ON a.id = ${alias}.account_id AND a.merchant_id = ${alias}.merchant_id`;
    const lastId = money.reduce((top, m) => Math.max(top, Number(m.last_id ?? 0)), 0);
    const accounts = merchantId == null ? null : await Promise.all([
      this.pool.query(`SELECT id, bank, label, status FROM ${this.t.accounts} WHERE merchant_id = ? ORDER BY id`, [merchantId]),
      this.pool.query(
        `SELECT a.id AS account_id, x.currency, ${receivedSql('x.')},
                SUM(${needsReview('x.')}) AS review_count, SUM(IF(${needsReview('x.')}, x.amount, 0)) AS review_total,
                MAX(x.received_at) AS last_at
           FROM ${this.t.tx} x ${ownAccount('x')}
          WHERE x.received_at >= ? AND x.received_at < ? AND x.merchant_id = ? AND x.id <= ?
          GROUP BY a.id, x.currency`,
        [r.fromTs, r.toTs, merchantId, lastId],
      ),
      this.pool.query(
        `SELECT a.id AS account_id, i.currency, COUNT(*) AS created, SUM(i.status = 'paid') AS paid
           FROM ${this.t.intents} i ${ownAccount('i')}
          WHERE i.created_at >= ? AND i.created_at < ? AND i.merchant_id = ?
          GROUP BY a.id, i.currency`,
        [r.fromTs, r.toTs, merchantId],
      ),
    ]);
    const n = (v) => Number(v ?? 0);
    const sum = (v) => (v == null ? '0.00' : String(v));
    const rowsOf = (key, rows) => rows.map((d) => ({
      [key]: d[key], currency: d.currency,
      matched_count: n(d.matched_count), matched_total: sum(d.matched_total),
      unmatched_count: n(d.unmatched_count), unmatched_total: sum(d.unmatched_total),
    }));
    const out = {
      range: { from: r.from, to: r.to },
      money: money.map((m) => ({
        currency: m.currency,
        ...receivedOf(m, withFees),
        review: { count: n(m.review_count), total: sum(m.review_total) },
        ...(days ? days(m.currency) : {}),
      })),
      requests: { created: n(req.created), paid: n(req.paid), pending: n(req.pending), expired: n(req.expired), cancelled: n(req.cancelled) },
      daily: daily ? rowsOf('day', daily) : undefined,
    };
    if (start) out.hourly = { start, rows: rowsOf('hour', more) };
    else if (more) out.daily_prior = rowsOf('day', more);
    if (accounts) {
      const [list, groups, reqs] = accounts;
      out.accounts = list.map((a) => ({ id: a.id, bank: a.bank, label: a.label, status: a.status }));
      for (const m of out.money) m.accounts = this.#accountRows(list, groups, reqs, m.currency);
    }
    if (topShops) {
      const ts = this.#scope(merchantId, 'x.merchant_id', shops);
      const top = await this.pool.query(
        `SELECT x.merchant_id, m.name, x.currency, COUNT(*) AS count, SUM(x.amount) AS total
           FROM ${this.t.tx} x JOIN ${this.t.merchants} m ON m.id = x.merchant_id
          WHERE x.received_at >= ? AND x.received_at < ?${ts.sql}
          GROUP BY x.merchant_id, x.currency ORDER BY SUM(x.amount) DESC, m.name`,
        [r.fromTs, r.toTs, ...ts.params],
      );
      const kept = new Map();
      out.top_shops = top.filter((x) => {
        const k = (kept.get(x.currency) ?? 0) + 1;
        kept.set(x.currency, k);
        return k <= 5;
      }).map((x) => ({ merchant_id: x.merchant_id, name: x.name, currency: x.currency, count: n(x.count), total: sum(x.total) }));
    }
    return out;
  }

  /**
   * A shop's rows in one currency: every account that is not disabled (zeros when it got nothing) and any account
   * with money in the range, plus one row (id null) for payments without one of the shop's accounts; most money
   * first. Each row: received / matched / unmatched / review, its requests, and its latest payment in the range.
   */
  #accountRows(list, groups, reqs, currency) {
    const of = (rows, id) => rows.find((x) => x.account_id === id && x.currency === currency);
    const row = (id) => {
      const g = of(groups, id);
      const q = of(reqs, id);
      return {
        id, ...receivedOf(g), review: { count: Number(g?.review_count ?? 0), total: sumOf(g?.review_total) },
        requests: { created: Number(q?.created ?? 0), paid: Number(q?.paid ?? 0) },
        last_received_at: dbTimeToIso(g?.last_at, this.tz),
      };
    };
    const rows = list.filter((a) => a.status !== 'disabled' || of(groups, a.id)).map((a) => row(a.id));
    if (of(groups, null)) rows.push(row(null));
    return rows.sort((a, b) => Number(b.received.total) - Number(a.received.total) || (a.id ?? Infinity) - (b.id ?? Infinity));
  }

  /** Per day x account x currency. */
  async daily({ merchantId = null, shops = null, from, to }) {
    const r = this.range(from, to);
    const s = this.#scope(merchantId, 'x.merchant_id', shops);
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

  // ---------- report pages (daily, monthly, statement, amounts) ----------

  /** The range of the same length just before r (for "vs the previous period"). */
  #previous(r) {
    const days = (Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000 + 1;
    const dayAt = (ms) => new Date(ms).toISOString().slice(0, 10);
    const start = Date.parse(`${r.from}T00:00:00Z`);
    return dayRange(dayAt(start - days * 86_400_000), dayAt(start - 86_400_000));
  }

  /** Currencies with received payments or requests in the range (for the currency switch), USD before KHR. */
  async #currencies(merchantId, r, shops = null) {
    const s = this.#scope(merchantId, 'merchant_id', shops);
    const rows = await this.pool.query(
      `SELECT currency FROM ${this.t.tx} WHERE received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL${s.sql}
       UNION SELECT currency FROM ${this.t.intents} WHERE created_at >= ? AND created_at < ?${s.sql}`,
      [r.fromTs, r.toTs, ...s.params, r.fromTs, r.toTs, ...s.params],
    );
    return rows.map((x) => x.currency).sort().reverse();
  }

  /** Received payments by group (or in all when group is null), currency only, shops' payments only (withFees: their fees). */
  #received(r, { merchantId, shops = null, currency, group = null, withFees = false }) {
    const s = this.#scope(merchantId, 'merchant_id', shops);
    return this.pool.query(
      `SELECT ${group ? `${group} AS gid, ` : ''}${RECEIVED_SQL}${withFees ? FEES_SQL : ''} FROM ${this.t.tx}
        WHERE received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL AND currency = ?${s.sql}${group ? ` GROUP BY ${group}` : ''}`,
      [r.fromTs, r.toTs, currency, ...s.params],
    );
  }

  /** Requests created in the range by group (or in all), currency only. */
  #requested(r, { merchantId, shops = null, currency, group = null }) {
    const s = this.#scope(merchantId, 'merchant_id', shops);
    return this.pool.query(
      `SELECT ${group ? `${group} AS gid, ` : ''}COUNT(*) AS created, SUM(status = 'paid') AS paid FROM ${this.t.intents}
        WHERE created_at >= ? AND created_at < ? AND currency = ?${s.sql}${group ? ` GROUP BY ${group}` : ''}`,
      [r.fromTs, r.toTs, currency, ...s.params],
    );
  }

  /**
   * Daily report: the range's received money (matched / not matched) and requests, one row per bank account of the
   * shop, or per shop with activity on the platform, against the same-length period before. withFees: the
   * platform fees of each part (the superadmin only).
   */
  async reportDaily({ merchantId = null, shops = null, from, to, currency = null, withFees = false }) {
    const r = this.range(from, to);
    const prev = this.#previous(r);
    const currencies = await this.#currencies(merchantId, r, shops);
    const cur = currency ?? currencies[0] ?? 'USD';
    const group = merchantId == null ? 'merchant_id' : 'account_id';
    const q = { merchantId, shops, currency: cur };
    const [now, before, reqs, [tNow], [tPrev], [tReq]] = await Promise.all([
      this.#received(r, { ...q, group, withFees }), this.#received(prev, { ...q, group }), this.#requested(r, { ...q, group }),
      this.#received(r, { ...q, withFees }), this.#received(prev, q), this.#requested(r, q),
    ]);
    let groups;
    if (merchantId == null) {
      const ids = [...new Set([...now, ...before, ...reqs].map((x) => x.gid).filter((x) => x != null))];
      groups = ids.length ? await this.pool.query(`SELECT id, name, code FROM ${this.t.merchants} WHERE id IN (${ids.map(() => '?').join(', ')})`, ids) : [];
    } else {
      groups = await this.pool.query(`SELECT id, label AS name, bank FROM ${this.t.accounts} WHERE merchant_id = ? ORDER BY id`, [merchantId]);
    }
    const of = (list, id) => list.find((x) => x.gid === id);
    const rows = groups.map((g) => ({
      id: g.id, name: g.name, ...(g.code ? { code: g.code } : {}), ...(g.bank ? { bank: g.bank } : {}),
      ...receivedOf(of(now, g.id), withFees), requests: requestsOf(of(reqs, g.id)), prev_received_total: sumOf(of(before, g.id)?.received_total),
    })).sort((a, b) => Number(b.received.total) - Number(a.received.total) || a.name.localeCompare(b.name));
    return {
      range: { from: r.from, to: r.to }, previous: { from: prev.from, to: prev.to }, currency: cur, currencies, rows,
      totals: { ...receivedOf(tNow, withFees), requests: requestsOf(tReq), prev_received_total: sumOf(tPrev?.received_total) },
    };
  }

  /**
   * Monthly report: every day of the month (YYYY-MM, default this month), and the days elapsed for averages.
   * withFees: the platform fees of each part (the superadmin only).
   */
  async reportMonthly({ merchantId = null, shops = null, month = null, currency = null, withFees = false }) {
    const today = new Date(Date.now() + this.tz * 60_000).toISOString().slice(0, 10);
    const m = month ?? today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new DayRangeError('เดือนต้องเป็นรูปแบบ YYYY-MM');
    const [y, mo] = m.split('-').map(Number);
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const r = dayRange(`${m}-01`, `${m}-${String(last).padStart(2, '0')}`);
    const currencies = await this.#currencies(merchantId, r, shops);
    const cur = currency ?? currencies[0] ?? 'USD';
    const q = { merchantId, shops, currency: cur };
    const [recv, reqs, [tRecv], [tReq]] = await Promise.all([
      this.#received(r, { ...q, group: "DATE_FORMAT(received_at, '%Y-%m-%d')", withFees }),
      this.#requested(r, { ...q, group: "DATE_FORMAT(created_at, '%Y-%m-%d')" }),
      this.#received(r, { ...q, withFees }), this.#requested(r, q),
    ]);
    const days = [];
    for (let d = 1; d <= last; d++) {
      const day = `${m}-${String(d).padStart(2, '0')}`;
      days.push({ day, ...receivedOf(recv.find((x) => x.gid === day), withFees), requests: requestsOf(reqs.find((x) => x.gid === day)) });
    }
    const daysElapsed = m < today.slice(0, 7) ? last : m === today.slice(0, 7) ? Number(today.slice(8, 10)) : 0;
    return {
      month: m, range: { from: r.from, to: r.to }, currency: cur, currencies, days, days_elapsed: daysElapsed,
      totals: { ...receivedOf(tRecv, withFees), requests: requestsOf(tReq) },
    };
  }

  /**
   * Statement: received payments with the running total of the period (before and after each one), newest first
   * on screen (oldestFirst for the CSV). shopId: the platform's shop filter (shops: a staff member's list). withOrders: each linked payment's
   * customer ref and request id, which are payment-request data. withFees: each payment's platform fee and the
   * period's fee total (the superadmin only).
   */
  async reportStatement({
    merchantId = null, shopId = null, shops = null, accountId = null, from, to, currency = null, page = 1, pageSize = 50, oldestFirst = false,
    limit = null, withOrders = false, withFees = false,
  }) {
    const r = this.range(from, to);
    const scopeId = merchantId ?? shopId;
    const currencies = await this.#currencies(scopeId, r, shops);
    const cur = currency ?? currencies[0] ?? 'USD';
    const where = ['x.received_at >= ?', 'x.received_at < ?', 'x.merchant_id IS NOT NULL', 'x.currency = ?'];
    const params = [r.fromTs, r.toTs, cur];
    if (accountId) {
      where.push('x.account_id = ?');
      params.push(accountId);
    }
    const s = this.#scope(scopeId, 'x.merchant_id', shops);
    const w = `${where.join(' AND ')}${s.sql}`;
    params.push(...s.params);
    const [{ n, total, fees }] = await this.pool.query(
      `SELECT COUNT(*) AS n, SUM(x.amount) AS total${withFees ? ', SUM(x.fee) AS fees' : ''} FROM ${this.t.tx} x WHERE ${w}`, params);
    const dir = oldestFirst ? 'ASC' : 'DESC';
    // the running total over the filtered payments (the window runs before the LIMIT), names joined to the page only
    const rows = await this.pool.query(
      `SELECT s.id, s.trx_id, s.amount, s.currency, s.received_at, s.intent_id, s.review_flag, s.reviewed_at, s.review_note,
              s.claimed_ref, s.merchant_id, m.name AS merchant_name, a.label AS account_label,${withOrders ? ' i.customer_ref, i.public_id AS order_id,' : ''}${withFees ? ' s.fee,' : ''}
              s.running - s.amount AS balance_before, s.running AS balance_after FROM (
         SELECT x.id, x.trx_id, x.amount, x.currency, x.received_at, x.intent_id, x.review_flag, x.reviewed_at, x.review_note,
                x.claimed_ref, x.merchant_id, x.account_id, x.fee, SUM(x.amount) OVER (ORDER BY x.received_at, x.id) AS running
           FROM ${this.t.tx} x
          WHERE ${w}
          ORDER BY x.received_at ${dir}, x.id ${dir} LIMIT ? OFFSET ?) s
         LEFT JOIN ${this.t.merchants} m ON m.id = s.merchant_id
         LEFT JOIN ${this.t.accounts} a ON a.id = s.account_id${withOrders ? `
         LEFT JOIN ${this.t.intents} i ON i.id = s.intent_id` : ''}
        ORDER BY s.received_at ${dir}, s.id ${dir}`,
      [...params, limit ?? pageSize, limit ? 0 : (page - 1) * pageSize],
    );
    return {
      range: { from: r.from, to: r.to }, currency: cur, currencies, total: Number(n), sum: sumOf(total), ...(withFees ? { fee_sum: sumOf(fees) } : {}),
      rows: rows.map((x) => ({
        ...x, balance_before: sumOf(x.balance_before), balance_after: sumOf(x.balance_after),
        received_at: dbTimeToIso(x.received_at, this.tz), reviewed_at: dbTimeToIso(x.reviewed_at, this.tz),
      })),
    };
  }

  /**
   * The statement as CSV, oldest first, with the running totals: at most max rows, and a last line saying so when
   * the period has more. withShop: a shop column (platform); withOrders: the customer column (payment-request data);
   * withFees: the platform fee column (the superadmin only).
   */
  async statementCsv({ max = 10_000, withShop = false, withOrders = false, withFees = false, page: _p, pageSize: _s, ...filters }) {
    const d = await this.reportStatement({ ...filters, withOrders, withFees, oldestFirst: true, limit: max });
    const kind = (x) => (x.intent_id ? 'order payment' : 'direct');
    const state = (x) => (x.intent_id ? 'matched' : x.review_flag && !x.reviewed_at ? 'needs review' : x.reviewed_at ? 'reviewed' : 'not matched');
    const columns = [
      ['received_at', 'received at'], ...(withShop ? [['merchant_name', 'shop']] : []), ['account_label', 'account'], ['trx_id', 'Trx ID'],
      ['claimed_ref', 'order'], ...(withOrders ? [['customer_ref', 'customer']] : []), ['kind', 'type'], ['state', 'status'], ['currency', 'currency'], ['amount', 'amount'],
      ...(withFees ? [['fee', 'fee']] : []), ['balance_before', 'running total before'], ['balance_after', 'running total after'],
    ];
    const rows = d.rows.map((x) => ({ ...x, kind: kind(x), state: state(x) }));
    if (d.total > rows.length) {
      rows.push({ [columns[0][0]]: `cut at the export limit: the first ${rows.length} of ${d.total} payments; choose a shorter period for the rest` });
    }
    return Reports.csv(rows, columns);
  }

  /**
   * Amounts: requests (kind 'requests', by price and outcome) or received payments (kind 'received', by amount and
   * match) grouped by amount: totals, ranges (per currency) and the 20 most frequent amounts.
   */
  async reportAmounts({ merchantId = null, shopId = null, shops = null, from, to, currency = null, kind = 'requests' }) {
    const r = this.range(from, to);
    const scopeId = merchantId ?? shopId;
    const currencies = await this.#currencies(scopeId, r, shops);
    const cur = currency ?? currencies[0] ?? 'USD';
    const s = this.#scope(scopeId, 'merchant_id', shops);
    const keys = kind === 'received' ? ['matched', 'unmatched', 'review'] : ['paid', 'cancelled', 'expired', 'pending'];
    const groups = kind === 'received'
      ? await this.pool.query(
        // unmatched counts every payment without an order (as Daily and Monthly do); review is a part of it
        `SELECT amount, COUNT(*) AS total, SUM(intent_id IS NOT NULL) AS matched,
                SUM(intent_id IS NULL) AS unmatched, SUM(${needsReview()}) AS review
           FROM ${this.t.tx} WHERE received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL AND currency = ?${s.sql}
          GROUP BY amount`,
        [r.fromTs, r.toTs, cur, ...s.params],
      )
      : await this.pool.query(
        `SELECT amount, COUNT(*) AS total, SUM(status = 'paid') AS paid, SUM(status = 'cancelled') AS cancelled,
                SUM(status = 'expired' OR (status = 'pending' AND expires_at <= NOW(3))) AS expired,
                SUM(status = 'pending' AND expires_at > NOW(3)) AS pending
           FROM ${this.t.intents} WHERE created_at >= ? AND created_at < ? AND currency = ?${s.sql}
          GROUP BY amount`,
        [r.fromTs, r.toTs, cur, ...s.params],
      );
    const counts = (g) => Object.fromEntries(['total', ...keys].map((k) => [k, Number(g?.[k] ?? 0)]));
    const edges = AMOUNT_EDGES[cur] ?? AMOUNT_EDGES.USD;
    const buckets = edges.map((lo, i) => ({ from: lo, to: edges[i + 1] ?? null, ...counts(null) }));
    const totals = counts(null);
    for (const g of groups) {
      const c = counts(g);
      const b = buckets.findLast((x) => Number(g.amount) >= x.from);
      for (const k of Object.keys(c)) {
        b[k] += c[k];
        totals[k] += c[k];
      }
    }
    const top = groups.map((g) => ({ amount: sumOf(g.amount), ...counts(g) }))
      .sort((a, b) => b.total - a.total || Number(a.amount) - Number(b.amount)).slice(0, 20);
    return { kind, range: { from: r.from, to: r.to }, currency: cur, currencies, totals, buckets, top };
  }

  /**
   * Fees (the superadmin only): the platform default rate, every shop with its rate now (fee_rate: its own, null = the
   * default; rate: what it pays), and for the range in one currency its received payments and the fees locked on
   * them, all / matched / not matched, and how many carry no fee (stored before fees existed). Most fees first.
   * Whatever the range: today's fees so far and yesterday's whole day (local days), in the same currency.
   */
  async reportFees({ from, to, currency = null }) {
    const r = this.range(from, to);
    const currencies = await this.#currencies(null, r);
    const cur = currency ?? currencies[0] ?? 'USD';
    const query = (group) => this.pool.query(
      `SELECT ${group ? 'merchant_id AS gid, ' : ''}${RECEIVED_SQL}${FEES_SQL}, SUM(fee IS NULL) AS no_fee_count FROM ${this.t.tx}
        WHERE received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL AND currency = ?${group ? ' GROUP BY merchant_id' : ''}`,
      [r.fromTs, r.toTs, cur],
    );
    const [shops, groups, [all], [def], days] = await Promise.all([
      this.pool.query(`SELECT id, name, code, status, fee_rate FROM ${this.t.merchants}`), query(true), query(false),
      this.pool.query(`SELECT ${defaultRateSql(this.t)} AS rate`), this.#feeDays(),
    ]);
    const defaultRate = String(def.rate);
    const rows = shops.map((m) => {
      const g = groups.find((x) => x.gid === m.id);
      return {
        id: m.id, name: m.name, code: m.code, status: m.status, fee_rate: m.fee_rate ?? null, rate: m.fee_rate ?? defaultRate,
        ...receivedOf(g, true), no_fee_count: Number(g?.no_fee_count ?? 0),
      };
    }).sort((a, b) => Number(b.received.fee) - Number(a.received.fee) || b.received.count - a.received.count || a.name.localeCompare(b.name));
    return {
      range: { from: r.from, to: r.to }, currency: cur, currencies, default_rate: defaultRate, rows,
      totals: { ...receivedOf(all, true), no_fee_count: Number(all?.no_fee_count ?? 0) },
      ...days(cur),
    };
  }

  /**
   * Today's fees so far and yesterday's whole day (local days) of all shops or one, for the superadmin's "today"
   * tiles: a function of the currency giving { today: { day, fee }, yesterday: { day, fee } }.
   */
  async #feeDays(merchantId = null, shops = null) {
    const today = new Date(Date.now() + this.tz * 60_000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const two = this.range(yesterday, today);
    const s = this.#scope(merchantId, 'merchant_id', shops);
    const start = `${today} 00:00:00.000`;
    const rows = await this.pool.query(
      `SELECT currency, SUM(IF(received_at >= ?, fee, 0)) AS today_fee, SUM(IF(received_at < ?, fee, 0)) AS yesterday_fee
         FROM ${this.t.tx} WHERE received_at >= ? AND received_at < ? AND merchant_id IS NOT NULL${s.sql} GROUP BY currency`,
      [start, start, two.fromTs, two.toTs, ...s.params],
    );
    return (currency) => {
      const row = rows.find((x) => x.currency === currency);
      return { today: { day: today, fee: sumOf(row?.today_fee) }, yesterday: { day: yesterday, fee: sumOf(row?.yesterday_fee) } };
    };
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

  /**
   * Received payments, newest first (filters as in #txWhere). withOrders: each row's order (public id, QR amount,
   * price, creation time, customer), which is payment-request data. withFees: each payment's platform fee (the
   * superadmin, and a shop's own users on its received page).
   */
  async transactions({ limit = 50, offset = 0, withOrders = false, withFees = false, ...filters } = {}) {
    const w = this.#txWhere(filters);
    const rows = await this.pool.query(
      `SELECT x.id, x.trx_id, x.bank, x.apv, x.amount, x.currency, x.payer_name, x.payer_account, x.method, x.merchant AS notice_name,
              x.received_at, x.paid_at, x.merchant_id, m.name AS merchant_name, x.account_id, a.label AS account_label,
              x.claimed_ref, x.intent_id, x.review_flag, x.reviewed_at, x.review_note, x.tg_chat_id${withFees ? ', x.fee' : ''}${withOrders ? `,
              i.public_id AS order_id, i.currency AS order_currency, i.amount AS order_amount, i.pay_amount AS order_pay_amount,
              i.created_at AS order_created_at, i.customer_ref` : ''}
         FROM ${this.t.tx} x
         LEFT JOIN ${this.t.merchants} m ON m.id = x.merchant_id
         LEFT JOIN ${this.t.accounts} a ON a.id = x.account_id${withOrders ? `
         LEFT JOIN ${this.t.intents} i ON i.id = x.intent_id` : ''}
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
      ...(withOrders ? { order_created_at: dbTimeToIso(x.order_created_at, this.tz) } : {}),
    }));
  }

  /** One page (1-based) of received payments and how many there are in all with these filters (null when count is false). */
  async transactionPage({ page = 1, pageSize = 50, count = true, withOrders = false, withFees = false, ...filters } = {}) {
    const w = this.#txWhere(filters);
    const [rows, n] = await Promise.all([
      this.transactions({ ...filters, withOrders, withFees, limit: pageSize, offset: (page - 1) * pageSize }),
      count ? this.pool.query(`SELECT COUNT(*) AS n FROM ${this.t.tx} x ${w.sql}`, w.params).then(([x]) => Number(x.n)) : null,
    ]);
    return { rows, total: n };
  }

  /**
   * Received payments as CSV, newest first (filters as in #txWhere): at most max rows, and a last line saying so
   * when more match. rows: payments written; total: payments matching.
   */
  async transactionsCsv({ max = 10_000, withFees = false, ...filters }) {
    const { rows, total } = await this.transactionPage({ ...filters, withFees, page: 1, pageSize: max });
    const out = [...rows];
    if (total > rows.length) {
      out.push({ received_at: `cut at the export limit: the newest ${rows.length} of ${total} payments; narrow the dates or filters for the rest` });
    }
    const text = Reports.csv(out, [
      ['received_at', 'received at'], ['trx_id', 'Trx ID'], ['apv', 'APV'], ['amount', 'amount'], ['currency', 'currency'],
      ['payer_name', 'payer'], ['payer_account', 'payer account'], ['method', 'method'], ['account_label', 'account'],
      ['claimed_ref', 'order'], ['review_flag', 'flag'], ['bank', 'bank'], // new columns go last: old positions stay
      ...(withFees ? [['fee', 'fee']] : []),
    ]);
    return { text, rows: rows.length, total };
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
