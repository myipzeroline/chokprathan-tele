import { requestContext, newRequestId } from './request-context.js';
import { truncateChars } from './audit-chain.js';
import { toDbTime, dbTimeToIso, dayRange } from './time.js';

const EXCLUDED = /^\/(?:health|favicon\.ico|robots\.txt)(?:[?/]|$)|^\/admin\/assets\/|^\/(?:banks|brand)\//;
const SECRET_PARAMS = /^(?:key|token|secret|password|signature)$/i;
const escapeLike = (s) => String(s).replace(/[\\%_]/g, '\\$&');
const COLUMNS = [
  'at', 'request_id', 'kind', 'method', 'path', 'status', 'duration_ms', 'ip', 'user_agent', 'actor_type', 'actor_id',
  'actor_label', 'merchant_id', 'error_code', 'summary', 'background',
];

export const isExcludedPath = (url) => EXCLUDED.test(url);

export function requestKind(url) {
  if (url.startsWith('/admin')) return 'console';
  if (url.startsWith('/v1/')) return 'api';
  if (url.startsWith('/pay/')) return 'pay';
  return 'public';
}

/** Query values of key/token/secret/password/signature parameters become *** (none are expected; belt and braces). */
export function redactPath(url) {
  const i = url.indexOf('?');
  if (i < 0) return url;
  const params = new URLSearchParams(url.slice(i + 1));
  let changed = false;
  for (const k of [...params.keys()]) {
    if (SECRET_PARAMS.test(k)) {
      params.set(k, '***');
      changed = true;
    }
  }
  return changed ? `${url.slice(0, i)}?${params}` : url;
}

/**
 * One row per HTTP request (and per outgoing webhook attempt): who, what, result, how long. Rows are queued
 * in memory and written in batches, so logging never makes a request wait or fail; if the database is
 * down the queue is capped and the overflow counted. Old rows are purged after the retention period.
 */
export class RequestLog {
  #queue = [];
  #dropped = 0;
  #timer = null;
  #flushing = null;
  #again = false;

  constructor({ pool, tables, logger, tzOffsetMinutes, flushMs = 1000, batchSize = 200, maxQueue = 10_000 }) {
    this.pool = pool;
    this.t = tables;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'request-log' });
    this.flushMs = flushMs;
    this.batchSize = batchSize;
    this.maxQueue = maxQueue;
  }

  get dropped() {
    return this.#dropped;
  }

  get queued() {
    return this.#queue.length;
  }

  add(e) {
    if (this.#queue.length >= this.maxQueue) {
      this.#dropped++;
      return;
    }
    this.#queue.push([
      toDbTime(e.at ?? new Date(), this.tz), truncateChars(e.requestId ?? null, 32), e.kind, String(e.method ?? '').slice(0, 8),
      truncateChars(redactPath(String(e.path ?? '')), 300), e.status ?? null, e.durationMs ?? null, truncateChars(e.ip ?? null, 64),
      truncateChars(e.userAgent ?? null, 300), e.actorType ?? null, e.actorId ?? null, truncateChars(e.actorLabel ?? null, 190),
      e.merchantId ?? null, truncateChars(e.errorCode ?? null, 60), truncateChars(e.summary ?? null, 300), e.background ? 1 : 0,
    ]);
    if (this.#queue.length >= this.batchSize && !this.#flushing) this.flush();
  }

  /**
   * Writes everything queued. One flush at a time: a call during a flush gets that flush, which makes one
   * more pass for rows added meanwhile (none after a failed write, so an outage never stacks up retries).
   * Never throws.
   */
  flush() {
    if (this.#flushing) {
      this.#again = true;
      return this.#flushing;
    }
    const p = (async () => {
      let written = 0;
      let failed = false;
      do {
        this.#again = false;
        const r = await this.#write().catch((err) => {
          this.log.warn({ err: err.message }, 'request log flush failed');
          return { written: 0, failed: true };
        });
        written += r.written;
        failed = r.failed;
      } while (this.#again && !failed && this.#queue.length);
      return written;
    })();
    this.#flushing = p;
    p.finally(() => {
      if (this.#flushing === p) this.#flushing = null;
    });
    return p;
  }

  async #write() {
    let written = 0;
    let failed = false;
    while (this.#queue.length) {
      const batch = this.#queue.splice(0, this.batchSize);
      try {
        await this.pool.query(
          `INSERT INTO ${this.t.requestLog} (${COLUMNS.join(', ')})
           VALUES ${batch.map(() => `(${COLUMNS.map(() => '?').join(', ')})`).join(', ')}`,
          batch.flat(),
        );
        written += batch.length;
      } catch (err) {
        const keep = batch.slice(0, Math.max(0, this.maxQueue - this.#queue.length));
        this.#dropped += batch.length - keep.length;
        this.#queue.unshift(...keep);
        this.log.warn({ err: err.message, queued: this.#queue.length, dropped: this.#dropped }, 'request log write failed, will retry');
        failed = true;
        break;
      }
    }
    return { written, failed };
  }

  start() {
    this.#timer ??= setInterval(() => {
      if (this.#queue.length && !this.#flushing) this.flush();
    }, this.flushMs);
    this.#timer.unref?.();
  }

  async stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    await this.flush();
  }

  /** Deletes rows older than `days`, in chunks so the table is never locked for long. */
  async purge(days) {
    const cutoff = toDbTime(new Date(Date.now() - days * 86_400_000), this.tz);
    let total = 0;
    for (;;) {
      const res = await this.pool.query(`DELETE FROM ${this.t.requestLog} WHERE at < ? LIMIT 10000`, [cutoff]);
      total += res.affectedRows;
      if (res.affectedRows < 10000) return total;
    }
  }

  /**
   * status: ok (<400) | rejected (4xx) | error (5xx or no answer). merchantIds (a staff member's list): only
   * requests of those shops, none of the platform's own. excludeActorIds hides those users' rows (the platform's
   * people: superadmin and staff, in shop views); hiddenPaths: requests under these paths are left out (the viewer
   * may not see them). Background refreshes are hidden unless includeBackground.
   */
  async list({
    merchantId, merchantIds = null, kinds = null, actorType, actorId, excludeActorIds = [], hiddenPaths = [], status = null, from, to, q,
    includeBackground = false, beforeId, limit = 100,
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
    for (const prefix of hiddenPaths ?? []) {
      where.push('path NOT LIKE ?');
      params.push(`${escapeLike(prefix)}%`);
    }
    if (kinds?.length) {
      where.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
      params.push(...kinds);
    }
    if (actorType) {
      where.push('actor_type = ?');
      params.push(actorType);
    }
    if (actorId != null) {
      where.push('actor_id = ?');
      params.push(actorId);
    }
    const excluded = (excludeActorIds ?? []).map(Number);
    if (excluded.length) {
      // COALESCE: rows without a user (customers, API keys) must stay
      where.push(`NOT (COALESCE(actor_type = 'user', FALSE) AND COALESCE(actor_id IN (${excluded.map(() => '?').join(', ')}), FALSE))`);
      params.push(...excluded);
    }
    if (status === 'ok') where.push('status < 400');
    if (status === 'rejected') where.push('status BETWEEN 400 AND 499');
    if (status === 'error') where.push('(status >= 500 OR status IS NULL)');
    if (from || to) {
      const r = dayRange(from ?? to, to ?? from);
      where.push('at >= ? AND at < ?');
      params.push(r.fromTs, r.toTs);
    }
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push('(path LIKE ? OR ip LIKE ? OR request_id LIKE ? OR actor_label LIKE ? OR summary LIKE ?)');
      params.push(like, like, like, like, like);
    }
    if (!includeBackground) where.push('background = 0');
    if (beforeId) {
      where.push('id < ?');
      params.push(beforeId);
    }
    params.push(Math.min(Math.max(1, Number(limit) || 100), 500));
    const rows = await this.pool.query(
      `SELECT * FROM ${this.t.requestLog} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      params,
    );
    return rows.map((r) => ({
      id: r.id,
      at: dbTimeToIso(r.at, this.tz),
      request_id: r.request_id,
      kind: r.kind,
      method: r.method,
      path: r.path,
      status: r.status,
      duration_ms: r.duration_ms,
      ip: r.ip,
      user_agent: r.user_agent,
      actor_type: r.actor_type,
      actor_id: r.actor_id,
      actor: r.actor_label,
      merchant_id: r.merchant_id,
      error_code: r.error_code,
      summary: r.summary,
      background: Boolean(r.background),
    }));
  }
}

/** One row per request, written once: when the answer is sent, or when the client hung up before it. */
function logOnce(requestLog, req, reply, s, errorCode = null) {
  if (s.logged || isExcludedPath(req.url)) return;
  s.logged = true;
  requestLog.add({
    at: new Date(),
    requestId: s.requestId,
    kind: s.kind,
    method: req.method,
    path: req.url,
    status: reply.statusCode,
    durationMs: Number((process.hrtime.bigint() - s.startedAt) / 1_000_000n),
    ip: s.ip,
    userAgent: s.userAgent,
    actorType: s.actor?.type ?? null,
    actorId: s.actor?.id ?? null,
    actorLabel: s.actor?.label ?? null,
    merchantId: s.merchantId ?? null,
    errorCode: s.errorCode ?? errorCode,
    summary: s.summary ?? null,
    // only the console's own refreshes, for a signed-in user, may be hidden from the default view
    background: s.background && s.kind === 'console' && s.actor?.type === 'user',
  });
}

/**
 * Opens the request context (request id, IP, device; routes add actor/shop/summary) for every request and
 * queues one request-log row when the response is done. Register before any route or other onRequest hook.
 * A client that hangs up early never gets a 'finish' (so no onResponse): its row is written when the handler
 * answers anyway, with error_code client_closed.
 */
export function registerRequestLogging(app, { requestLog }) {
  app.addHook('onRequest', (req, reply, done) => {
    const store = {
      requestId: newRequestId(),
      startedAt: process.hrtime.bigint(),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      kind: requestKind(req.url),
      background: req.headers['x-background'] === '1',
      actor: null,
      merchantId: null,
      summary: null,
      errorCode: null,
    };
    req.logStore = store;
    reply.header('x-request-id', store.requestId);
    reply.raw.once('close', () => {
      if (reply.raw.writableFinished) return; // answered normally: onResponse writes the row
      store.clientClosed = true;
      if (store.sending) logOnce(requestLog, req, reply, store, 'client_closed');
    });
    requestContext.run(store, done);
  });
  app.addHook('onSend', (req, reply, payload, done) => {
    const s = req.logStore;
    if (s) {
      s.sending = true;
      if (s.clientClosed) logOnce(requestLog, req, reply, s, 'client_closed');
    }
    done(null, payload);
  });
  app.addHook('onResponse', (req, reply, done) => {
    if (req.logStore) logOnce(requestLog, req, reply, req.logStore);
    done();
  });
}
