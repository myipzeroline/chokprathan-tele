import crypto from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import { normalizeAmount, normalizeCurrency } from './parser.js';
import { parseTimeInput } from './time.js';
import { IntentError } from './intents.js';
import { registerIntentRoutes } from './api-intents.js';
import { renderAdminPage } from './adminpage.js';

const MAX_WAIT_SEC = 60;
const DEFAULT_CLAIM_WINDOW_MIN = 30;

function tokenMatches(req, expected) {
  if (!expected) return false;
  const auth = req.headers.authorization ?? '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-api-key'] ?? '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const isDbError = (err) =>
  err?.sqlState != null || /^(ER_|ECONN|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE)/.test(err?.code ?? '');

export function buildApi({
  config, repo, pipeline, doorbell, telegramStatus = () => ({ enabled: false }), intents = null, intentBell = null, logger,
}) {
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }), // long-polls would flood the log
    trustProxy: true,
    ajv: { customOptions: { allowUnionTypes: true } },
  });

  const requireApi = async (req, reply) => {
    if (!tokenMatches(req, config.http.apiToken)) return reply.code(401).send({ ok: false, error: 'unauthorized' });
  };
  const requireIngest = async (req, reply) => {
    if (!config.http.ingestToken) return reply.code(404).send({ ok: false, error: 'ingest_disabled' });
    if (!tokenMatches(req, config.http.ingestToken)) return reply.code(401).send({ ok: false, error: 'unauthorized' });
  };

  /**
   * Long-poll helper: run `fetch`; if the result is not "done", sleep until the doorbell rings
   * (a new transaction was committed) or `waitSec` passes, then fetch again.
   * The waiter is registered BEFORE each fetch, so a commit between fetch and wait is never missed.
   */
  async function waitFor(fetch, isDone, waitSec, reply, bell = doorbell, key = undefined) {
    const deadline = Date.now() + waitSec * 1000;
    let waiter = null;
    let clientGone = false;
    const onClose = () => {
      clientGone = true;
      waiter?.cancel();
    };
    reply.raw.once('close', onClose);
    try {
      for (;;) {
        const remaining = deadline - Date.now();
        waiter = remaining > 0 && !clientGone ? bell.wait(remaining, key) : null;
        const result = await fetch();
        if (isDone(result) || !waiter) return result;
        if (!(await waiter.promise)) return result;
      }
    } finally {
      waiter?.cancel();
      reply.raw.off('close', onClose);
    }
  }

  app.get('/', async () => ({ ok: true, service: 'aba-payments' }));
  app.get('/favicon.ico', async (req, reply) => reply.code(204).header('cache-control', 'public, max-age=86400').send());

  // Admin dashboard. The HTML holds no data; every call it makes needs the API token the admin types in.
  app.get('/admin', async (req, reply) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    reply.headers({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; `
        + `script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    return reply.type('text/html; charset=utf-8').send(renderAdminPage({
      nonce, merchant: intents?.merchantName ?? 'ABA', intentsEnabled: Boolean(intents),
    }));
  });

  // Public: just up/down (for uptime monitors). With the API token: full details.
  app.get('/health', async (req, reply) => {
    const db = await repo.ping().then(() => 'up', () => 'down');
    const ok = db === 'up';
    const body = tokenMatches(req, config.http.apiToken)
      ? {
        ok,
        db,
        telegram: telegramStatus(),
        pipeline: { ...pipeline.stats, queue: pipeline.queueLength },
        uptime_sec: Math.round(process.uptime()),
      }
      : { ok };
    return reply.code(ok ? 200 : 503).send(body);
  });

  // Feed. Keep the last `id` you processed and pass it back as after_id -> every row exactly once.
  // wait=N turns it into a long-poll that answers the moment a new transaction is stored.
  app.get('/api/transactions', {
    onRequest: requireApi,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          after_id: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, default: 0 },
          currency: { type: 'string' },
          status: { type: 'string', enum: ['all', 'unclaimed', 'claimed'], default: 'all' },
          since: { type: 'string' },
          order: { type: 'string', enum: ['asc', 'desc'], default: 'asc' }, // desc = newest first (dashboards)
        },
      },
    },
  }, async (req, reply) => {
    const q = req.query;
    const currency = q.currency ? normalizeCurrency(q.currency) : null;
    if (q.currency && !currency) return reply.code(400).send({ ok: false, error: 'currency must be USD or KHR' });
    const since = q.since ? parseTimeInput(q.since) : null;
    if (q.since && !since) return reply.code(400).send({ ok: false, error: 'since must be ISO-8601 or epoch' });

    const params = { afterId: q.after_id, limit: q.limit, currency, status: q.status, since, order: q.order };
    const rows = await waitFor(() => repo.list(params), (r) => r.length > 0, q.wait, reply);
    return { ok: true, data: rows, next_after_id: rows.length ? Math.max(...rows.map((r) => r.id)) : q.after_id };
  });

  app.get('/api/transactions/:trx_id', {
    onRequest: requireApi,
    schema: { params: { type: 'object', properties: { trx_id: { type: 'string', minLength: 1, maxLength: 40 } } } },
  }, async (req, reply) => {
    const row = await repo.getByTrxId(req.params.trx_id.trim());
    return row ? { ok: true, data: row } : reply.code(404).send({ ok: false, error: 'not_found' });
  });

  // Mark a payment as used by your order (atomic, one payment -> one ref). wait=N blocks until it arrives.
  app.post('/api/transactions/claim', {
    onRequest: requireApi,
    schema: {
      body: {
        type: 'object',
        required: ['ref'],
        properties: {
          ref: { type: 'string', minLength: 1, maxLength: 191 },
          trx_id: { type: 'string', minLength: 1, maxLength: 40 },
          amount: { type: ['string', 'number'] },
          currency: { type: 'string' },
          since: { type: ['string', 'number'] },
          wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, default: 0 },
        },
      },
    },
  }, async (req, reply) => {
    const b = req.body;
    const ref = b.ref.trim();
    if (!ref) return reply.code(400).send({ ok: false, error: 'ref is required' });

    let params;
    if (b.trx_id) {
      params = { trxId: b.trx_id.trim(), ref };
    } else {
      const amount = normalizeAmount(b.amount);
      const currency = normalizeCurrency(b.currency);
      if (!amount || !currency) {
        return reply.code(400).send({ ok: false, error: 'send trx_id, or amount + currency (USD/KHR)' });
      }
      const since = b.since != null ? parseTimeInput(b.since) : new Date(Date.now() - DEFAULT_CLAIM_WINDOW_MIN * 60_000);
      if (!since) return reply.code(400).send({ ok: false, error: 'since must be ISO-8601 or epoch' });
      params = { amount, currency, since, ref };
    }

    const r = await waitFor(() => repo.claim(params), (x) => x.status !== 'not_found', b.wait, reply);
    switch (r.status) {
      case 'claimed':
        return { ok: true, already_claimed: r.already, data: r.row };
      case 'conflict':
        return reply.code(409).send({ ok: false, error: 'already_claimed', data: r.row });
      case 'ref_conflict':
        return reply.code(409).send({ ok: false, error: 'ref_already_used', data: r.row });
      default:
        return reply.code(404).send({ ok: false, error: 'not_found' });
    }
  });

  // Push a raw notification text (Android notification forwarder, scripts, tests).
  app.post('/api/ingest', {
    onRequest: requireIngest,
    schema: {
      body: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 4000 },
          received_at: { type: ['string', 'number'] },
          source: { type: 'string', pattern: '^[a-z0-9_-]{1,20}$' },
        },
      },
    },
  }, async (req, reply) => {
    const receivedAt = req.body.received_at != null ? parseTimeInput(req.body.received_at) : new Date();
    if (!receivedAt) return reply.code(400).send({ ok: false, error: 'received_at must be ISO-8601 or epoch' });
    const result = await pipeline.submit({ text: req.body.text, receivedAt, source: req.body.source ?? 'http' });
    return { ok: true, ...result };
  });

  if (intents) {
    registerIntentRoutes(app, { intents, intentBell, requireApi, waitFor });
  } else {
    app.route({
      method: ['GET', 'POST'],
      url: '/api/payment-intents*',
      onRequest: requireApi,
      handler: async (req, reply) => reply.code(503).send({ ok: false, error: 'payment_requests_disabled', message: 'set KHQR_TEMPLATE in .env' }),
    });
  }

  app.setNotFoundHandler((req, reply) => reply.code(404).send({ ok: false, error: 'route_not_found' }));
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof IntentError) {
      return reply.code(err.statusCode).send({ ok: false, error: err.code, message: err.message, ...(err.data && { data: err.data }) });
    }
    if (err.validation) return reply.code(400).send({ ok: false, error: err.message });
    if (isDbError(err)) {
      req.log.error({ err }, 'database error');
      return reply.code(503).send({ ok: false, error: 'database_unavailable' });
    }
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ ok: false, error: err.message });
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ ok: false, error: 'internal_error' });
  });

  return app;
}
