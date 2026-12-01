import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { renderPayPage, renderMessagePage } from './paypage.js';

/** Payment-request API (for the shop backend, token required) + the public payment page. */
export function registerIntentRoutes(app, { intents, intentBell, requireApi, waitFor }) {
  const wait = { type: 'integer', minimum: 0, maximum: 60, default: 0 };

  app.post('/api/payment-intents', {
    onRequest: requireApi,
    schema: {
      body: {
        type: 'object',
        required: ['order_ref', 'amount'],
        properties: {
          order_ref: { type: 'string' },
          amount: { type: ['string', 'number'] },
          currency: { type: 'string' },
          ttl_sec: { type: 'integer' },
          customer_ref: { type: 'string' },
          return_url: { type: 'string' },
          metadata: { type: 'object' },
        },
      },
    },
  }, async (req, reply) => {
    const { created, intent } = await intents.create(req.body);
    return reply.code(created ? 201 : 200).send({ ok: true, created, data: intent });
  });

  app.get('/api/payment-intents', {
    onRequest: requireApi,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'paid', 'expired', 'cancelled'] },
          after_id: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          order: { type: 'string', enum: ['asc', 'desc'], default: 'asc' },
        },
      },
    },
  }, async (req) => ({
    ok: true,
    data: await intents.list({
      status: req.query.status, afterId: req.query.after_id, limit: req.query.limit, order: req.query.order,
    }),
  }));

  // wait=N: long-poll until the order is no longer pending (paid / expired / cancelled)
  app.get('/api/payment-intents/:order_ref', {
    onRequest: requireApi,
    schema: { querystring: { type: 'object', properties: { wait } } },
  }, async (req, reply) => {
    const intent = await waitFor(
      () => intents.getByOrderRef(req.params.order_ref),
      (i) => !i || i.status !== 'pending',
      req.query.wait, reply, intentBell, `o:${req.params.order_ref}`,
    );
    return intent ? { ok: true, data: intent } : reply.code(404).send({ ok: false, error: 'not_found' });
  });

  app.post('/api/payment-intents/:order_ref/cancel', { onRequest: requireApi }, async (req) => ({
    ok: true,
    data: await intents.cancel(req.params.order_ref),
  }));

  app.post('/api/payment-intents/:order_ref/match', {
    onRequest: requireApi,
    schema: {
      body: {
        type: 'object',
        required: ['trx_id'],
        properties: { trx_id: { type: 'string', minLength: 1, maxLength: 40 }, force: { type: 'boolean', default: false } },
      },
    },
  }, async (req) => ({
    ok: true,
    data: await intents.manualMatch(req.params.order_ref, req.body.trx_id.trim(), { force: req.body.force }),
  }));

  // ---------- public payment page (no token; the random public_id is the capability) ----------
  const params = { type: 'object', properties: { public_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' } } };
  const secure = (reply, nonce) => reply.headers({
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    ...(nonce && {
      'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; `
        + `script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    }),
  });

  app.get('/pay/:public_id', { schema: { params } }, async (req, reply) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    secure(reply, nonce).type('text/html; charset=utf-8');
    const row = await intents.getRowByPublicId(req.params.public_id);
    if (!row) return reply.code(404).send(renderMessagePage('Payment request not found', nonce));
    return reply.send(renderPayPage({ state: intents.toPublic(row), publicId: req.params.public_id, nonce }));
  });

  app.get('/pay/:public_id/qr.png', {
    schema: { params, querystring: { type: 'object', properties: { download: { type: 'string' } } } },
  }, async (req, reply) => {
    secure(reply);
    const row = await intents.getRowByPublicId(req.params.public_id);
    if (!row) return reply.code(404).send({ ok: false, error: 'not_found' });
    const view = intents.toPublic(row);
    if (view.status !== 'pending') return reply.code(410).send({ ok: false, error: `payment request is ${view.status}` });
    const png = await QRCode.toBuffer(row.qr_string, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 640 });
    const name = `${view.merchant}-${view.pay_amount}-${view.currency}.png`.replace(/[^A-Za-z0-9.-]+/g, '-');
    return reply
      .type('image/png')
      .header('content-disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`)
      .send(png);
  });

  app.get('/pay/:public_id/status', {
    schema: { params, querystring: { type: 'object', properties: { wait: { ...wait, maximum: 30 } } } },
  }, async (req, reply) => {
    secure(reply);
    const load = async () => {
      const row = await intents.getRowByPublicId(req.params.public_id);
      return row ? intents.toPublic(row) : null;
    };
    const view = await waitFor(load, (v) => !v || v.status !== 'pending', req.query.wait, reply, intentBell, `p:${req.params.public_id}`);
    return view ? { ok: true, data: view } : reply.code(404).send({ ok: false, error: 'not_found' });
  });

  app.post('/pay/:public_id/renew', { schema: { params } }, async (req, reply) => {
    secure(reply);
    return { ok: true, data: await intents.renewPublic(req.params.public_id) };
  });
}
