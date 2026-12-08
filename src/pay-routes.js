import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { renderPayPage, renderMessagePage } from './paypage.js';
import { waitFor } from './longpoll.js';
import { annotateRequest } from './request-context.js';

/**
 * Public payment page for customers. No login: the random public id (128 bits) in the link is the
 * capability, and the page shows only what the customer needs (shop name, amount, QR, status).
 */
export function registerPayRoutes(app, { intents, intentBell }) {
  const params = { type: 'object', properties: { public_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' } } };
  const secure = (reply, nonce) => reply.headers({
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
    ...(nonce && {
      'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; `
        + `script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    }),
  });

  app.get('/pay/:public_id', { schema: { params } }, async (req, reply) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    secure(reply, nonce).type('text/html; charset=utf-8');
    const row = await intents.getRowByPublicId(req.params.public_id);
    if (row) annotateRequest({ merchantId: row.merchant_id });
    if (!row) return reply.code(404).send(renderMessagePage('Payment request not found', nonce));
    return reply.send(renderPayPage({ state: intents.toPublic(row), publicId: req.params.public_id, nonce, bank: row.bank }));
  });

  app.get('/pay/:public_id/qr.png', {
    schema: { params, querystring: { type: 'object', properties: { download: { type: 'string', maxLength: 5 } } } },
  }, async (req, reply) => {
    secure(reply);
    const row = await intents.getRowByPublicId(req.params.public_id);
    if (row) annotateRequest({ merchantId: row.merchant_id });
    if (!row) return reply.code(404).send({ ok: false, error: 'not_found' });
    const view = intents.toPublic(row);
    if (view.status !== 'pending') return reply.code(410).send({ ok: false, error: 'gone', message: `payment request is ${view.status}` });
    const png = await QRCode.toBuffer(row.qr_string, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 640 });
    const name = `${view.merchant}-${view.pay_amount}-${view.currency}.png`.replace(/[^A-Za-z0-9.-]+/g, '-');
    return reply
      .type('image/png')
      .header('content-disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`)
      .send(png);
  });

  app.get('/pay/:public_id/status', {
    schema: { params, querystring: { type: 'object', properties: { wait: { type: 'integer', minimum: 0, maximum: 30, default: 0 } } } },
  }, async (req, reply) => {
    secure(reply);
    const view = await waitFor({
      fetch: async () => {
        const row = await intents.getRowByPublicId(req.params.public_id);
        if (row) annotateRequest({ merchantId: row.merchant_id });
        return row ? intents.toPublic(row) : null;
      },
      isDone: (v) => !v || v.status !== 'pending',
      waitSec: req.query.wait, reply, bell: intentBell, key: `p:${req.params.public_id}`,
    });
    return view ? { ok: true, data: view } : reply.code(404).send({ ok: false, error: 'not_found' });
  });

  app.post('/pay/:public_id/renew', { schema: { params } }, async (req) => ({
    ok: true, data: await intents.renewPublic(req.params.public_id),
  }));
}
