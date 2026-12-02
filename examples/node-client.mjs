// Minimal client for the merchant API (Node.js 18+, no dependencies). Copy into your website backend.
//
//   import { AbaPayClient } from './node-client.mjs';
//   const aba = new AbaPayClient({ baseUrl: 'https://abax.chokprathan.com', keyId: 'mk_...', secret: 'sk_...' });
//   const { data } = await aba.createPayment({ amount: '12.50', currency: 'USD' });
//   // data.order_ref is a UUIDv7 made by the server (or pass your own orderRef); save it + data.id with the order,
//   // then redirect the customer to data.pay_url, or show data.qr_image_url / data.qr_string yourself
//   const paid = await aba.getPayment(data.id, { wait: 25 }); // returns as soon as it is paid (or after 25 s)
//
// Keep the secret on the server only (never in a browser or mobile app).
import crypto from 'node:crypto';

export class AbaPayError extends Error {
  constructor(status, body) {
    super(body?.message ?? body?.error ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error;
    this.body = body;
  }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

export class AbaPayClient {
  constructor({ baseUrl, keyId, secret, timeoutMs = 70_000 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.keyId = keyId;
    this.secret = secret;
    this.timeoutMs = timeoutMs;
  }

  /** Signs and sends one request. `path` includes the query string exactly as sent. */
  async request(method, path, body, { idempotencyKey } = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString('hex'); // new for every request, also for retries
    const base = `v1:${timestamp}:${nonce}:${method}:${path}:${sha256(raw)}`;
    const headers = {
      'x-api-key': this.keyId,
      'x-timestamp': String(timestamp),
      'x-nonce': nonce,
      'x-signature': `v1=${crypto.createHmac('sha256', this.secret).update(base).digest('hex')}`,
    };
    if (raw) headers['content-type'] = 'application/json';
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    const res = await fetch(`${this.baseUrl}${path}`, {
      method, headers, body: raw || undefined, signal: AbortSignal.timeout(this.timeoutMs),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new AbaPayError(res.status, json);
    return json;
  }

  /**
   * Creates a payment request. Leave orderRef out to get a fresh UUIDv7 order_ref from the server (recommended:
   * it can never collide), or pass your own. Safe to retry: the Idempotency-Key makes network retries exact
   * replays, and the same order_ref with the same amount returns the same request.
   */
  async createPayment({ orderRef, amount, currency = 'USD', accountId, ttlSec, customerRef, returnUrl, metadata },
    { idempotencyKey = crypto.randomUUID(), retries = 2 } = {}) {
    const body = { amount: String(amount), currency };
    if (orderRef) body.order_ref = orderRef;
    if (accountId) body.account_id = accountId;
    if (ttlSec) body.ttl_sec = ttlSec;
    if (customerRef) body.customer_ref = customerRef;
    if (returnUrl) body.return_url = returnUrl;
    if (metadata) body.metadata = metadata;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request('POST', '/v1/payments', body, { idempotencyKey });
      } catch (err) {
        const retryable = !(err instanceof AbaPayError) || err.status >= 500 || err.code === 'request_in_progress';
        if (!retryable || attempt >= retries) throw err;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }

  /** wait = 0..60 seconds: long-poll until the payment is no longer pending. */
  getPayment(id, { wait = 0 } = {}) {
    return this.request('GET', `/v1/payments/${encodeURIComponent(id)}${wait ? `?wait=${wait}` : ''}`);
  }

  findByOrder(orderRef, { wait = 0 } = {}) {
    const q = new URLSearchParams({ order_ref: orderRef });
    if (wait) q.set('wait', String(wait));
    return this.request('GET', `/v1/payments?${q}`);
  }

  cancelPayment(id) {
    return this.request('POST', `/v1/payments/${encodeURIComponent(id)}/cancel`);
  }

  accounts() {
    return this.request('GET', '/v1/accounts');
  }

  ping() {
    return this.request('GET', '/v1/ping');
  }

  /**
   * Webhook check (express: use express.raw({ type: 'application/json' }) so you get the exact bytes).
   * Returns the parsed event, or throws. Process each event id once (deliveries can repeat).
   * Event types:
   *   payment.paid      the order was paid: event.data.status 'paid', event.data.transaction = the ABA payment
   *   payment.unlinked  shop staff undid a wrong link: the order is no longer paid (event.data.status 'cancelled');
   *                     create a new payment request with the same order_ref if the customer still has to pay
   *   ping              "send test event" button in the console
   */
  static verifyWebhook({ secret, rawBody, timestamp, signature, toleranceSec = 300 }) {
    const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSec) throw new Error('webhook timestamp too old');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature ?? ''));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('bad webhook signature');
    return JSON.parse(body);
  }
}
