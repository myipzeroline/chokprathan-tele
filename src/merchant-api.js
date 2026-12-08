import { sha256hex } from './security.js';
import { keyActor } from './audit.js';
import { waitFor } from './longpoll.js';
import { annotateRequest } from './request-context.js';
import { bankLogoPath } from './bank-logos.js';

const KEY_ID_RE = /^mk_[A-Za-z0-9_-]{1,40}$/;

/**
 * Merchant API v1 (for the merchant's website / backend). Merchants can only create payment requests
 * (locked-amount KHQR) and read their status. Every request is signed with the merchant's API key.
 */
export function registerMerchantApi(app, { apiKeys, merchants, intents, intentBell, audit, config }) {
  const base = String(config?.http?.publicBaseUrl ?? '').replace(/\/+$/, ''); // logo links shops can show on their sites
  const authenticate = async (req) => {
    const presented = String(req.headers['x-api-key'] ?? '');
    let verified;
    try {
      verified = await apiKeys.verifyRequest({
        keyId: req.headers['x-api-key'],
        timestamp: req.headers['x-timestamp'],
        nonce: req.headers['x-nonce'],
        signature: req.headers['x-signature'],
        method: req.method,
        path: req.url,
        rawBody: req.rawBody ?? '',
        ip: req.ip,
      });
    } catch (err) {
      annotateRequest({
        actor: { type: 'api_key', id: err.keyRowId ?? null, label: KEY_ID_RE.test(presented) ? presented : null },
        merchantId: err.merchantId ?? null,
      });
      throw err;
    }
    req.apiKey = verified.key;
    req.merchant = verified.merchant;
    annotateRequest({ actor: keyActor(verified.key), merchantId: verified.merchant.id });
  };
  const scope = { preHandler: authenticate };
  const wait = { type: 'integer', minimum: 0, maximum: 60, default: 0 };
  const api = (intent) => {
    if (!intent) return intent;
    const { merchant_id: _m, webhook_status: _w, matched_by: _b, ...rest } = intent;
    return rest;
  };

  app.get('/v1/ping', scope, async (req) => ({
    ok: true,
    merchant: { code: req.merchant.code, name: req.merchant.name },
    key: req.apiKey.key_id,
    server_time: Math.floor(Date.now() / 1000),
  }));

  app.get('/v1/accounts', scope, async (req) => {
    const accounts = await merchants.listAccounts(req.merchant.id);
    return {
      ok: true,
      data: accounts.map((a) => ({
        id: a.id, label: a.label, name: a.khqr_name, bank: a.bank, logo_url: `${base}${bankLogoPath(a.bank) ?? ''}`, ready: a.status === 'active',
      })),
    };
  });

  app.post('/v1/payments', {
    ...scope,
    schema: {
      body: {
        type: 'object',
        required: ['amount'], // order_ref left out -> the server assigns a UUIDv7
        additionalProperties: false,
        properties: {
          order_ref: { type: 'string' },
          amount: { type: ['string', 'number'] },
          currency: { type: 'string' },
          account_id: { type: 'integer', minimum: 1 },
          ttl_sec: { type: 'integer' },
          customer_ref: { type: 'string' },
          return_url: { type: 'string' },
          metadata: { type: 'object' },
        },
      },
    },
  }, async (req, reply) => {
    const merchantId = req.merchant.id;
    const result = await apiKeys.idempotent(merchantId, req.headers['idempotency-key'], sha256hex(req.rawBody ?? ''), async () => {
      const account = await merchants.accountForPayment(merchantId, req.body.account_id ?? null);
      // (who created it is kept on the request itself: created_via = key id; no audit row on this hot path)
      const { created, intent } = await intents.create({ merchantId, account, input: req.body, createdVia: req.apiKey.key_id });
      return { status: created ? 201 : 200, body: { ok: true, created, data: api(intent) } };
    });
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    const d = result.body?.data;
    if (d) annotateRequest({ summary: `order ${d.order_ref} ${d.pay_amount} ${d.currency} ${result.body.created ? 'created' : 'existing'}${result.replayed ? ' replayed' : ''}` });
    return reply.code(result.status).send(result.body);
  });

  app.get('/v1/payments/:id', {
    ...scope,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' } } },
      querystring: { type: 'object', properties: { wait } },
    },
  }, async (req, reply) => {
    const intent = await waitFor({
      fetch: () => intents.getByPublicId(req.merchant.id, req.params.id),
      isDone: (i) => !i || i.status !== 'pending',
      waitSec: req.query.wait, reply, bell: intentBell, key: `p:${req.params.id}`,
    });
    return intent ? { ok: true, data: api(intent) } : reply.code(404).send({ ok: false, error: 'not_found', message: 'payment not found' });
  });

  // Cancel an unpaid request (the order was cancelled on the website). Its unique amount is freed at once.
  app.post('/v1/payments/:id/cancel', {
    ...scope,
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' } } } },
  }, async (req, reply) => {
    const merchantId = req.merchant.id;
    const found = await intents.getByPublicId(merchantId, req.params.id);
    if (!found) return reply.code(404).send({ ok: false, error: 'not_found', message: 'payment not found' });
    const intent = await intents.cancel(merchantId, found.order_ref);
    annotateRequest({ summary: `cancel ${intent.order_ref}` });
    // the change log never slows the API: written in the background (a failure is logged and alerted)
    audit?.record({ actor: keyActor(req.apiKey), merchantId, action: 'payment.cancel', target: intent.order_ref, ip: req.ip }).catch(() => {});
    return { ok: true, data: api(intent) };
  });

  app.get('/v1/payments', {
    ...scope,
    schema: {
      querystring: {
        type: 'object',
        required: ['order_ref'],
        properties: { order_ref: { type: 'string', minLength: 1, maxLength: 100 }, wait },
      },
    },
  }, async (req, reply) => {
    const merchantId = req.merchant.id;
    const intent = await waitFor({
      fetch: () => intents.getByOrderRef(merchantId, req.query.order_ref),
      isDone: (i) => !i || i.status !== 'pending',
      waitSec: req.query.wait, reply, bell: intentBell, key: `o:${merchantId}:${req.query.order_ref}`,
    });
    return intent ? { ok: true, data: api(intent) } : reply.code(404).send({ ok: false, error: 'not_found', message: 'payment not found' });
  });
}
