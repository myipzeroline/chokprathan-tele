import Fastify, { LogController } from 'fastify';
import { registerMerchantApi } from './merchant-api.js';
import { registerConsoleApi } from './console-api.js';
import { registerConsoleStatic } from './console-static.js';
import { registerPayRoutes } from './pay-routes.js';
import { registerBankLogos } from './bank-logos.js';
import { registerBrand } from './brand.js';
import { registerRequestLogging } from './request-log.js';

// Cloudflare edge ranges (https://www.cloudflare.com/ips/). Requests are only believed to come "via a proxy"
// when the TCP peer is one of these (or a local proxy); otherwise X-Forwarded-For is ignored, so nobody can
// fake their IP (IP allowlists, login rate limits, audit log) by sending that header themselves.
export const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

/** TRUST_PROXY: "true" | "false" | list of: loopback, linklocal, uniquelocal, cloudflare, IPs, CIDRs. */
export function trustProxySetting(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  return v.split(',').map((s) => s.trim()).filter(Boolean).flatMap((s) => (s === 'cloudflare' ? CLOUDFLARE_RANGES : [s]));
}

const isDbError = (err) =>
  err?.sqlState != null || /^(ER_|ECONN|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE)/.test(err?.code ?? '');

/**
 * HTTP server:
 *   /v1/*          merchant API (HMAC-signed requests from the merchant's backend)
 *   /admin, /admin/api/*  console (people; cookie session + CSRF + 2FA)
 *   /pay/*         public payment page for customers
 *   /health        up/down for monitors
 *   /health/telegram  the platform bot: 200 reading and sending, 503 stuck / stopped (for an uptime monitor)
 */
export function buildApi(deps) {
  const { config, logger, pingDb } = deps;
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }), // long-polls would flood the log
    trustProxy: trustProxySetting(config.http.trustProxy),
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { allowUnionTypes: true, removeAdditional: false } },
  });

  // request context + request log first, so every later hook and route runs inside it
  if (deps.requestLog) registerRequestLogging(app, deps);

  // JSON only (no text/plain: blocks "simple" cross-site form posts), and keep the exact bytes for signatures.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    parseJson(req, body, done);
  });

  const hsts = config.security.cookieSecure;
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'no-referrer');
    if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'DENY');
    if (hsts) reply.header('strict-transport-security', 'max-age=31536000');
    if (req.url.startsWith('/v1/') || req.url.startsWith('/admin/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get('/', async (req, reply) => reply.redirect('/admin'));
  app.get('/favicon.ico', async (req, reply) => reply.code(204).header('cache-control', 'public, max-age=86400').send());
  app.get('/robots.txt', async (req, reply) => reply.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.get('/health', async (req, reply) => {
    const ok = await pingDb().then(() => true, () => false);
    return reply.code(ok ? 200 : 503).header('cache-control', 'no-store').send({ ok });
  });
  app.get('/health/telegram', async (req, reply) => {
    const h = deps.telegramPanel
      ? await deps.telegramPanel.health().catch(() => ({ ok: false, reading: 'error', sending: 'error' }))
      : { ok: false, reading: 'off', sending: 'off' };
    return reply.code(h.ok ? 200 : 503).header('cache-control', 'no-store').send(h);
  });

  registerMerchantApi(app, deps);
  registerConsoleApi(app, deps);
  registerConsoleStatic(app);
  registerPayRoutes(app, deps);
  registerBankLogos(app);
  registerBrand(app);

  const noteError = (req, code) => {
    if (req.logStore) req.logStore.errorCode = code;
  };
  app.setNotFoundHandler((req, reply) => {
    noteError(req, 'route_not_found');
    return reply.code(404).send({ ok: false, error: 'route_not_found' });
  });
  app.setErrorHandler((err, req, reply) => {
    if (err.validation) {
      noteError(req, 'invalid_request');
      return reply.code(400).send({ ok: false, error: 'invalid_request', message: err.message });
    }
    const status = Number(err.statusCode);
    if (status >= 400 && status < 500) {
      const ours = typeof err.code === 'string' && !/^(FST_|ERR_)/.test(err.code);
      noteError(req, ours ? err.code : 'bad_request');
      if (status === 429 || status === 401 || status === 403) {
        req.log.warn({ url: req.url.split('?')[0], code: err.code, ip: req.ip }, 'request refused');
      }
      return reply.code(status).send({
        ok: false,
        error: ours ? err.code : 'bad_request',
        message: err.message,
        ...(ours && err.data && { data: err.data }),
      });
    }
    if (isDbError(err)) {
      noteError(req, 'database_unavailable');
      req.log.error({ err }, 'database error');
      return reply.code(503).send({ ok: false, error: 'database_unavailable', message: 'database unavailable, try again' });
    }
    if (status === 503 && err.code) {
      noteError(req, err.code);
      return reply.code(503).send({ ok: false, error: err.code, message: err.message });
    }
    noteError(req, 'internal_error');
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ ok: false, error: 'internal_error', message: 'internal error' });
  });

  return app;
}
