import { dbTimeToIso } from './time.js';

/** Append-only record of who did what (users, API keys, the system). Never throws into the caller. */
export class AuditLog {
  constructor({ pool, tables, logger, tzOffsetMinutes }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'audit' });
  }

  async record({ actor = null, merchantId = null, action, target = null, ip = null, details = null }) {
    try {
      await this.pool.query(
        `INSERT INTO ${this.t.audit} (actor_type, actor_id, actor_label, merchant_id, action, target, ip, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [actor?.type ?? 'system', actor?.id ?? null, actor?.label?.slice(0, 190) ?? null, merchantId, action,
          target ? String(target).slice(0, 190) : null, ip, details ? JSON.stringify(details).slice(0, 4000) : null],
      );
    } catch (err) {
      this.log.error({ err, action }, 'audit write failed');
    }
  }

  async list({ merchantId = undefined, limit = 100, beforeId = null }) {
    const where = [];
    const params = [];
    if (merchantId !== undefined) {
      where.push('merchant_id = ?');
      params.push(merchantId);
    }
    if (beforeId) {
      where.push('id < ?');
      params.push(beforeId);
    }
    params.push(limit);
    const rows = await this.pool.query(
      `SELECT * FROM ${this.t.audit} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      params,
    );
    return rows.map((r) => ({
      id: r.id, at: dbTimeToIso(r.at, this.tz), actor_type: r.actor_type, actor: r.actor_label, merchant_id: r.merchant_id,
      action: r.action, target: r.target, ip: r.ip, details: r.details ? JSON.parse(r.details) : null,
    }));
  }
}

export const userActor = (user) => ({ type: 'user', id: user.id, label: user.email });
export const keyActor = (key) => ({ type: 'api_key', id: key.id, label: key.key_id });
