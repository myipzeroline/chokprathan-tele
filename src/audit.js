import { dbTimeToIso, toDbTime, dayRange } from './time.js';
import { GENESIS_HASH, auditRowHash, truncateChars } from './audit-chain.js';
import { currentRequest } from './request-context.js';

/** Field names whose values never go into the log; a change to them is recorded as CHANGED_MARK. */
export const SECRET_FIELDS = new Set([
  'password_hash', 'password', 'totp_secret_enc', 'totp_secret', 'secret', 'secret_enc', 'webhook_secret_enc',
  'webhook_secret', 'token', 'csrf', 'signature', 'cookie',
]);
export const CHANGED_MARK = '(เปลี่ยนแล้ว)';
export const PLATFORM_LABEL = 'ผู้ดูแลแพลตฟอร์ม';

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** { field: [old, new] } for the listed fields that differ (secrets masked); null when nothing changed. */
export function diffChanges(before, after, fields) {
  const out = {};
  for (const f of fields) {
    const a = before?.[f];
    const b = after?.[f];
    if (same(a, b)) continue;
    out[f] = SECRET_FIELDS.has(f) ? CHANGED_MARK : [a ?? null, b ?? null];
  }
  return Object.keys(out).length ? out : null;
}

const ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeLike = (s) => String(s).replace(/[\\%_]/g, '\\$&');
const COLUMNS = `id, at, DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f') AS at_text, actor_type, actor_id, actor_label, merchant_id,
  action, target, ip, user_agent, request_id, reason, changes, details, prev_hash, hash`;

function parseJson(text) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text; // cut at the length cap
  }
}

/**
 * Append-only record of who did what (users, API keys, the system), with old and new values.
 * Each row is chained to the previous one by hash (see audit-chain.js) and MariaDB triggers reject
 * UPDATE/DELETE on the table. Request facts (IP, device, request id, actor, shop) come from the request
 * context when the caller does not pass them. Never throws into the caller.
 */
export class AuditLog {
  constructor({ pool, tables, logger, tzOffsetMinutes, onFailure = () => {} }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'audit' });
    this.onFailure = onFailure;
  }

  #row(entry) {
    const ctx = currentRequest();
    const pick = (value, fallback) => (value === undefined ? fallback : value);
    const actor = pick(entry.actor, ctx?.actor ?? null);
    const json = (v, max) => (v == null ? null : truncateChars(typeof v === 'string' ? v : JSON.stringify(v), max));
    return {
      actor_type: actor?.type ?? 'system',
      actor_id: actor?.id ?? null,
      actor_label: truncateChars(actor?.label ?? null, 190),
      merchant_id: pick(entry.merchantId, ctx?.merchantId ?? null),
      action: String(entry.action).slice(0, 60),
      target: truncateChars(entry.target == null ? null : String(entry.target), 190),
      ip: truncateChars(pick(entry.ip, ctx?.ip ?? null), 64),
      user_agent: truncateChars(pick(entry.userAgent, ctx?.userAgent ?? null), 300),
      request_id: truncateChars(pick(entry.requestId, ctx?.requestId ?? null), 32),
      reason: truncateChars(entry.reason ?? null, 500),
      changes: json(entry.changes, 8000),
      details: json(entry.details, 4000),
    };
  }

  async record(entry) {
    const row = this.#row(entry);
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let conn = null;
      try {
        conn = await this.pool.getConnection();
        await conn.beginTransaction();
        // the head row is the lock: writers (this process, CLI scripts) take turns, so the chain never forks
        const [head] = await conn.query(`SELECT last_hash FROM ${this.t.auditHead} WHERE id = 1 FOR UPDATE`);
        const prev = head?.last_hash ?? GENESIS_HASH;
        const full = { ...row, at: toDbTime(new Date(), this.tz) };
        const hash = auditRowHash(prev, full);
        const res = await conn.query(
          `INSERT INTO ${this.t.audit} (at, actor_type, actor_id, actor_label, merchant_id, action, target, ip, user_agent,
                                        request_id, reason, changes, details, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [full.at, full.actor_type, full.actor_id, full.actor_label, full.merchant_id, full.action, full.target, full.ip,
            full.user_agent, full.request_id, full.reason, full.changes, full.details, prev, hash],
        );
        await conn.query(`UPDATE ${this.t.auditHead} SET last_id = ?, last_hash = ? WHERE id = 1`, [res.insertId, hash]);
        await conn.commit();
        return { id: Number(res.insertId), hash };
      } catch (err) {
        await conn?.rollback().catch(() => {});
        if (attempt === ATTEMPTS) {
          this.log.error({ err, action: row.action }, 'audit write failed');
          try {
            this.onFailure({ action: row.action, err });
          } catch { /* alerting must not break the caller */ }
          return null;
        }
        await sleep(50 * attempt);
      } finally {
        conn?.release();
      }
    }
    return null;
  }

  /**
   * merchantId undefined/null = every shop; merchantIds (a staff member's list): only rows of those shops, none of the
   * platform's own; action ending in "." = a group; platformActorIds = anonymise those users; hiddenActions: groups
   * ("fee.") left out entirely (the viewer may not see them).
   */
  async list({
    merchantId, merchantIds = null, actorType, actorId, action, from, to, q, beforeId, limit = 100, platformActorIds = [], hiddenActions = [],
  } = {}) {
    const where = [];
    const params = [];
    if (merchantId != null) {
      where.push('merchant_id = ?');
      params.push(merchantId);
    }
    if (merchantIds != null) {
      where.push(merchantIds.length ? `merchant_id IN (${merchantIds.map(() => '?').join(', ')})` : 'FALSE');
      params.push(...merchantIds);
    }
    for (const group of hiddenActions ?? []) {
      where.push('action NOT LIKE ?');
      params.push(`${escapeLike(group)}%`);
    }
    if (actorType) {
      where.push('actor_type = ?');
      params.push(actorType);
    }
    // shop views: the platform admin's identity, IP, device and request id are hidden, so they must not be
    // searchable or filterable either (that would reveal them one guess at a time)
    const hidden = (platformActorIds ?? []).map(Number);
    if (actorId != null && hidden.includes(Number(actorId))) return [];
    const isHidden = hidden.length
      ? `(COALESCE(actor_type = 'user', FALSE) AND COALESCE(actor_id IN (${hidden.map(() => '?').join(', ')}), FALSE))`
      : null;
    if (actorId != null) {
      where.push('actor_id = ?');
      params.push(actorId);
    }
    if (action) {
      if (action.endsWith('.')) {
        // a group: "login." = login, login.failed, login.locked, ...
        where.push('(action = ? OR action LIKE ?)');
        params.push(action.slice(0, -1), `${escapeLike(action)}%`);
      } else {
        where.push('action = ?');
        params.push(action);
      }
    }
    if (from || to) {
      const r = dayRange(from ?? to, to ?? from);
      where.push('at >= ? AND at < ?');
      params.push(r.fromTs, r.toTs);
    }
    if (q) {
      const like = `%${escapeLike(q)}%`;
      const open = '(target LIKE ? OR details LIKE ? OR changes LIKE ?)';
      const hiddenFields = '(ip LIKE ? OR request_id LIKE ? OR actor_label LIKE ?)';
      if (isHidden) {
        where.push(`(${open} OR (NOT ${isHidden} AND ${hiddenFields}))`);
        params.push(like, like, like, ...hidden, like, like, like);
      } else {
        where.push(`(${open} OR ${hiddenFields})`);
        params.push(like, like, like, like, like, like);
      }
    }
    if (beforeId) {
      where.push('id < ?');
      params.push(beforeId);
    }
    params.push(Math.min(Math.max(1, Number(limit) || 100), 500));
    const rows = await this.pool.query(
      `SELECT ${COLUMNS} FROM ${this.t.audit} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      params,
    );
    return rows.map((r) => {
      const anon = r.actor_type === 'user' && hidden.includes(Number(r.actor_id));
      return {
        id: r.id,
        at: dbTimeToIso(r.at, this.tz),
        actor_type: r.actor_type,
        actor_id: anon ? null : r.actor_id,
        actor: anon ? PLATFORM_LABEL : r.actor_label,
        merchant_id: r.merchant_id,
        action: r.action,
        target: r.target,
        ip: anon ? null : r.ip,
        user_agent: anon ? null : r.user_agent,
        request_id: anon ? null : r.request_id,
        reason: r.reason,
        changes: parseJson(r.changes),
        details: parseJson(r.details),
      };
    });
  }

  async head() {
    const [h] = await this.pool.query(`SELECT last_id, last_hash FROM ${this.t.auditHead} WHERE id = 1`);
    return { lastId: h?.last_id == null ? null : Number(h.last_id), lastHash: h?.last_hash ?? GENESIS_HASH };
  }

  /**
   * Re-computes the chain from row `fromId` (exclusive; its stored hash is trusted) or from the start, and keeps
   * going after a break (re-anchoring on the stored hash) so later rows are still checked. Reports every break:
   * missing_hash (row written outside the app), prev_mismatch (rows removed or inserted before it),
   * hash_mismatch (row content edited), head_mismatch (rows cut off the end).
   */
  async verify({ fromId = null, maxBreaks = 50 } = {}) {
    let prev = GENESIS_HASH;
    let lastHashed = null;
    let cursor = 0;
    if (fromId != null) {
      const [start] = await this.pool.query(`SELECT id, hash FROM ${this.t.audit} WHERE id = ?`, [fromId]);
      if (!start?.hash) {
        return { ok: false, checked: 0, lastId: null, lastHash: null, brokenAt: Number(fromId), reason: 'missing_hash', breaks: [{ id: Number(fromId), reason: 'missing_hash' }], breakCount: 1 };
      }
      prev = start.hash;
      lastHashed = Number(start.id);
      cursor = Number(start.id);
    }
    let checked = 0;
    let breakCount = 0;
    const breaks = [];
    const note = (id, reason) => {
      breakCount++;
      if (breaks.length < maxBreaks) breaks.push({ id: Number(id), reason });
    };
    let head = null;
    for (let round = 0; round < 5; round++) {
      for (;;) {
        const rows = await this.pool.query(`SELECT ${COLUMNS} FROM ${this.t.audit} WHERE id > ? ORDER BY id LIMIT 1000`, [cursor]);
        if (!rows.length) break;
        for (const r of rows) {
          cursor = Number(r.id);
          checked++;
          if (!r.hash) {
            note(r.id, 'missing_hash'); // the chain skips it: the next hashed row links to the previous one
            continue;
          }
          if (r.prev_hash !== prev) note(r.id, 'prev_mismatch');
          else if (auditRowHash(prev, { ...r, at: r.at_text.slice(0, 23) }) !== r.hash) note(r.id, 'hash_mismatch');
          prev = r.hash;
          lastHashed = Number(r.id);
        }
      }
      head = await this.head();
      if (head.lastId === lastHashed && head.lastHash === prev) break;
      if (head.lastId != null && (lastHashed == null || head.lastId > lastHashed)) continue; // rows landed meanwhile
      note(head.lastId ?? lastHashed ?? 0, 'head_mismatch');
      break;
    }
    return {
      ok: breakCount === 0, checked, lastId: lastHashed, lastHash: lastHashed == null ? null : prev,
      brokenAt: breaks[0]?.id ?? null, reason: breaks[0]?.reason ?? null, breaks, breakCount,
    };
  }
}

export const userActor = (user) => ({ type: 'user', id: user.id, label: user.email });
export const keyActor = (key) => ({ type: 'api_key', id: key.id, label: key.key_id });
