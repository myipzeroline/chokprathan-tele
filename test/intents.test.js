// Integration test: payment requests end-to-end against the MariaDB in .env (throw-away zzti_<pid>_* tables).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.DB_TABLE_PREFIX = `zzti_${process.pid}_`;
process.env.API_TOKEN = 'test-api-token';
process.env.INGEST_TOKEN = 'test-ingest-token';

const { config, tableNames } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { migrate } = await import('../src/schema.js');
const { Repo } = await import('../src/repo.js');
const { Doorbell } = await import('../src/doorbell.js');
const { IngestPipeline } = await import('../src/pipeline.js');
const { PaymentIntents } = await import('../src/intents.js');
const { WebhookDispatcher, signWebhook } = await import('../src/webhook.js');
const { decodeKhqr } = await import('../src/khqr.js');
const { buildApi } = await import('../src/api.js');
const { default: pino } = await import('pino');

// BOU BIBI's printed USD KHQR
const SHOP_QR_USD = '00020101021130510016abaakhppxxx@abaa01151251011071351770208ABA Bank5204581453038405802KH5908BOU BIBI'
  + '6010PHNOM PENH624268380010PAYWAY@ABA010714919800209031985503630428FB';

const tables = tableNames();
const pool = createPool({ ...config.db, poolSize: 5 });
const logger = pino({ level: 'silent' });
const paidEvents = [];
const reviews = [];
let app;
let intents;
let txBell;
let dbOk = true;

const API = { authorization: 'Bearer test-api-token' };
const RUN = String(Date.now()).slice(-7);
const ref = (s) => `${s}-${RUN}`;
const create = (payload) => app.inject({ method: 'POST', url: '/api/payment-intents', headers: API, payload });
const getIntent = (orderRef, wait = 0) => app.inject({ method: 'GET', url: `/api/payment-intents/${orderRef}?wait=${wait}`, headers: API });
const pay = (amount, trx, receivedAt) => app.inject({
  method: 'POST',
  url: '/api/ingest',
  headers: { authorization: 'Bearer test-ingest-token' },
  payload: {
    text: `$${amount} paid by TEST PAYER (*999) on Dec 01, 09:00 AM via ABA PAY at BOU BIBI. Trx. ID: ${trx}, APV: 1.`,
    ...(receivedAt && { received_at: receivedAt }),
  },
});
const later = (ms, fn) => new Promise((r) => setTimeout(r, ms)).then(fn);
const publicId = (intent) => intent.pay_url.split('/pay/')[1];

before(async () => {
  try {
    await migrate(pool, tables);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const repo = new Repo(pool, { tables, tzOffsetMinutes: config.db.tzOffsetMinutes });
  txBell = new Doorbell();
  const intentBell = new Doorbell();
  const pipeline = new IngestPipeline({ repo, doorbell: txBell, logger, tzOffsetMinutes: config.aba.tzOffsetMinutes });
  intents = new PaymentIntents({
    pool, tables, logger,
    tzOffsetMinutes: config.db.tzOffsetMinutes,
    template: SHOP_QR_USD,
    settings: { slots: 10, graceSec: 60, reviewAfterSec: 0, webhook: true },
    publicBaseUrl: 'http://pay.test',
    bell: intentBell,
    txBell,
    hooks: { onPaid: (intent, tx) => paidEvents.push({ intent, tx }), onReview: (r) => reviews.push(r) },
  });
  app = buildApi({ config, repo, pipeline, doorbell: txBell, intents, intentBell, logger });
  await app.ready();
});

after(async () => {
  await app?.close();
  if (dbOk) await pool.query(`DROP TABLE IF EXISTS ${tables.tx}, ${tables.unparsed}, ${tables.intents}`);
  await pool.end();
});

test('orders with the same total get different amounts and a valid locked KHQR', async (t) => {
  if (!dbOk) return t.skip();
  const got = [];
  for (const n of [1, 2, 3]) {
    const r = await create({ order_ref: ref(`A${n}`), amount: '1.20' });
    assert.equal(r.statusCode, 201, r.body);
    got.push(r.json().data);
  }
  assert.deepEqual(got.map((i) => i.pay_amount), ['1.19', '1.18', '1.17']);
  const qr = decodeKhqr(got[0].qr_string);
  assert.equal(qr.crcValid, true);
  assert.equal(qr.dynamic, true);
  assert.equal(qr.currency, 'USD');
  assert.equal(qr.amount, '1.19');
  assert.equal(qr.merchantId, '125101107135177');
  assert.match(got[0].pay_url, /^http:\/\/pay\.test\/pay\/[A-Za-z0-9_-]{22}$/);
  assert.equal(got[0].adjustment, '-0.01');
});

test('same order again is idempotent; a changed total gets a new amount', async (t) => {
  if (!dbOk) return t.skip();
  const again = await create({ order_ref: ref('A1'), amount: 1.2 });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().created, false);
  assert.equal(again.json().data.pay_amount, '1.19');
  const changed = (await create({ order_ref: ref('A1'), amount: '2.00' })).json().data;
  assert.equal(changed.amount, '2.00');
  assert.equal(changed.pay_amount, '1.99');
});

test('a customer cannot hold more than 3 unpaid requests', async (t) => {
  if (!dbOk) return t.skip();
  for (const n of [1, 2, 3]) assert.equal((await create({ order_ref: ref(`C${n}`), amount: '3.00', customer_ref: `cust-${RUN}` })).statusCode, 201);
  const fourth = await create({ order_ref: ref('C4'), amount: '3.00', customer_ref: `cust-${RUN}` });
  assert.equal(fourth.statusCode, 429);
  assert.equal(fourth.json().error, 'too_many_pending');
});

test('bank notification links to the order automatically; long-poll answers right away', async (t) => {
  if (!dbOk) return t.skip();
  const intent = (await create({ order_ref: ref('M1'), amount: '5.00' })).json().data;
  assert.equal(intent.pay_amount, '4.99');
  const unsubscribe = txBell.subscribe(() => intents.kick());
  const started = Date.now();
  const [res] = await Promise.all([getIntent(ref('M1'), 10), later(300, () => pay('4.99', `${RUN}01`))]);
  unsubscribe();
  const body = res.json().data;
  assert.equal(body.status, 'paid');
  assert.equal(body.trx_id, `${RUN}01`);
  assert.equal(body.matched_by, 'auto');
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started}ms`);
  const [tx] = await pool.query(`SELECT claimed_ref FROM ${tables.tx} WHERE trx_id = ?`, [`${RUN}01`]);
  assert.equal(tx.claimed_ref, ref('M1'));
  const event = paidEvents.find((e) => e.intent.order_ref === ref('M1'));
  assert.equal(event.tx.payer_name, 'TEST PAYER');
});

test('a payment made before the order existed is not linked', async (t) => {
  if (!dbOk) return t.skip();
  await pay('6.99', `${RUN}02`, new Date(Date.now() - 120_000).toISOString());
  const intent = (await create({ order_ref: ref('B1'), amount: '7.00' })).json().data;
  assert.equal(intent.pay_amount, '6.99');
  await intents.runOnce();
  assert.equal((await getIntent(ref('B1'))).json().data.status, 'pending');
});

test('wrong amount is not linked but reported; staff can link it by hand', async (t) => {
  if (!dbOk) return t.skip();
  await create({ order_ref: ref('W1'), amount: '8.00' }); // pay 7.99
  await pay('8.00', `${RUN}03`); // customer paid the full price instead
  await intents.runOnce();
  assert.equal((await getIntent(ref('W1'))).json().data.status, 'pending');
  const review = reviews.find((r) => r.transaction.trx_id === `${RUN}03`);
  assert.equal(review.reason, 'paid_full_price');
  assert.equal(review.intent.order_ref, ref('W1'));

  const manual = await app.inject({ method: 'POST', url: `/api/payment-intents/${ref('W1')}/match`, headers: API, payload: { trx_id: `${RUN}03` } });
  assert.equal(manual.statusCode, 200, manual.body);
  assert.equal(manual.json().data.matched_by, 'manual');

  await create({ order_ref: ref('W2'), amount: '9.00' });
  await pay('8.50', `${RUN}04`);
  const refused = await app.inject({ method: 'POST', url: `/api/payment-intents/${ref('W2')}/match`, headers: API, payload: { trx_id: `${RUN}04` } });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error, 'amount_mismatch');
  const forced = await app.inject({ method: 'POST', url: `/api/payment-intents/${ref('W2')}/match`, headers: API, payload: { trx_id: `${RUN}04`, force: true } });
  assert.equal(forced.statusCode, 200);
});

test('late payment after expiry is not linked and is reported', async (t) => {
  if (!dbOk) return t.skip();
  await create({ order_ref: ref('E1'), amount: '10.00' }); // pay 9.99
  await pool.query(`UPDATE ${tables.intents} SET expires_at = NOW(3) - INTERVAL 5 MINUTE WHERE order_ref = ?`, [ref('E1')]);
  await intents.runOnce();
  await pay('9.99', `${RUN}05`);
  await intents.runOnce();
  assert.equal((await getIntent(ref('E1'))).json().data.status, 'expired');
  assert.equal(reviews.find((r) => r.transaction.trx_id === `${RUN}05`).reason, 'late_payment');
});

test('paying an already paid order twice is reported', async (t) => {
  if (!dbOk) return t.skip();
  await pay('4.99', `${RUN}06`);
  await intents.runOnce();
  const review = reviews.find((r) => r.transaction.trx_id === `${RUN}06`);
  assert.equal(review.reason, 'double_payment');
  assert.equal(review.intent.order_ref, ref('M1'));
});

test('when all unique amounts are taken: 503; cancelling frees one', async (t) => {
  if (!dbOk) return t.skip();
  const amounts = [];
  for (let n = 1; n <= 10; n++) amounts.push((await create({ order_ref: ref(`S${n}`), amount: '11.00' })).json().data.pay_amount);
  assert.equal(new Set(amounts).size, 10);
  assert.ok(amounts.every((a) => Number(a.split('.')[1]) % 5 !== 0), `round amounts must be skipped: ${amounts}`);
  const full = await create({ order_ref: ref('S11'), amount: '11.00' });
  assert.equal(full.statusCode, 503);
  assert.equal(full.json().error, 'no_free_amount');
  await app.inject({ method: 'POST', url: `/api/payment-intents/${ref('S5')}/cancel`, headers: API });
  assert.equal((await create({ order_ref: ref('S11'), amount: '11.00' })).json().data.pay_amount, amounts[4]);
});

test('10 simultaneous orders with the same total never share an amount', async (t) => {
  if (!dbOk) return t.skip();
  const res = await Promise.all(Array.from({ length: 10 }, (_, n) => create({ order_ref: ref(`P${n}`), amount: '12.00' })));
  const amounts = res.map((r) => r.json().data.pay_amount);
  assert.equal(new Set(amounts).size, 10, amounts.join(','));
});

test('customer can get a new QR after expiry from the payment page', async (t) => {
  if (!dbOk) return t.skip();
  const intent = (await create({ order_ref: ref('R1'), amount: '13.00' })).json().data;
  await pool.query(`UPDATE ${tables.intents} SET expires_at = NOW(3) - INTERVAL 10 SECOND WHERE order_ref = ?`, [ref('R1')]);
  const renewed = await app.inject({ method: 'POST', url: `/pay/${publicId(intent)}/renew` });
  assert.equal(renewed.statusCode, 200, renewed.body);
  assert.equal(renewed.json().data.status, 'pending');
  assert.ok(renewed.json().data.expires_at > Date.now() + 500_000);
  const again = await app.inject({ method: 'POST', url: `/pay/${publicId(intent)}/renew` });
  assert.equal(again.statusCode, 409, 'a valid QR is not renewed');
});

test('payment page, QR image and status endpoint', async (t) => {
  if (!dbOk) return t.skip();
  const intent = (await getIntent(ref('A2'))).json().data;
  const page = await app.inject({ method: 'GET', url: `/pay/${publicId(intent)}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.headers['content-security-policy'], /script-src 'nonce-/);
  assert.match(page.body, /BOU BIBI/);
  assert.match(page.body, /\$1\.18/);
  const png = await app.inject({ method: 'GET', url: `/pay/${publicId(intent)}/qr.png` });
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.deepEqual([...png.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const status = await app.inject({ method: 'GET', url: `/pay/${publicId(intent)}/status` });
  assert.equal(status.json().data.status, 'pending');
  assert.equal(status.json().data.trx_id, undefined, 'public view hides internals');
  assert.equal((await app.inject({ method: 'GET', url: '/pay/AAAAAAAAAAAAAAAAAAAAAA' })).statusCode, 404);
  const paidIntent = (await getIntent(ref('M1'))).json().data;
  assert.equal((await app.inject({ method: 'GET', url: `/pay/${publicId(paidIntent)}/qr.png` })).statusCode, 410);
});

test('webhook: signed, delivered once per event, retried after a failure', async (t) => {
  if (!dbOk) return t.skip();
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = received.length === 1 ? 500 : 200; // first delivery fails
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const secret = 'test-secret-123456';
  const dispatcher = new WebhookDispatcher({
    pool, tables, intents, logger, url: `http://127.0.0.1:${server.address().port}/hook`, secret,
  });
  try {
    await dispatcher.runOnce();
    await pool.query(`UPDATE ${tables.intents} SET webhook_next_at = NOW(3) WHERE webhook_status = 'pending'`);
    await dispatcher.runOnce();
  } finally {
    server.close();
  }
  const rows = await pool.query(`SELECT order_ref, webhook_status, webhook_attempts FROM ${tables.intents} WHERE status = 'paid' ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.order_ref), [ref('M1'), ref('W1'), ref('W2')]);
  assert.ok(rows.every((r) => r.webhook_status === 'sent'), JSON.stringify(rows));
  assert.equal(received.length, 4);
  assert.equal(received[0].headers['x-webhook-id'], received[3].headers['x-webhook-id'], 'the failed event is retried with the same id');
  for (const r of received) {
    assert.equal(r.headers['x-webhook-signature'], signWebhook(secret, r.headers['x-webhook-timestamp'], r.body));
  }
  const event = JSON.parse(received[3].body);
  assert.equal(event.type, 'payment_intent.paid');
  assert.ok(event.data.transaction.trx_id);
});

test('validation and auth', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await app.inject({ method: 'POST', url: '/api/payment-intents', payload: { order_ref: 'x', amount: 1 } })).statusCode, 401);
  assert.equal((await create({ order_ref: ref('V1'), amount: '-1' })).statusCode, 400);
  assert.equal((await create({ order_ref: 'bad ref!', amount: '1.00' })).statusCode, 400);
  assert.equal((await create({ order_ref: ref('V2'), amount: '1000.50', currency: 'KHR' })).statusCode, 400);
  assert.equal((await create({ order_ref: ref('V3'), amount: '1.00', return_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await getIntent('missing-order')).statusCode, 404);
});

test('burst: 40 orders paid at the same moment are all linked in one run; a duplicate payment loses', async (t) => {
  if (!dbOk) return t.skip();
  const orders = Array.from({ length: 40 }, (_, n) => ({ order_ref: ref(`Z${n}`), amount: `${20 + n}.00` }));
  const created = await Promise.all(orders.map((o) => create(o)));
  const intentsByRef = Object.fromEntries(created.map((r) => [r.json().data.order_ref, r.json().data]));
  await pay(intentsByRef[ref('Z0')].pay_amount, `${RUN}Z0first`);
  await Promise.all(orders.map((o, n) => pay(intentsByRef[o.order_ref].pay_amount, `${RUN}Z${n}`)));
  const started = Date.now();
  const matched = await intents.runOnce();
  assert.equal(matched.length, 40, `linked ${matched.length}/40 in ${Date.now() - started}ms`);
  const rows = await pool.query(`SELECT order_ref, status, trx_id FROM ${tables.intents} WHERE order_ref LIKE ?`, [`Z%-${RUN}`]);
  assert.equal(rows.filter((r) => r.status === 'paid').length, 40);
  assert.equal(rows.find((r) => r.order_ref === ref('Z0')).trx_id, `${RUN}Z0first`, 'the earlier payment wins');
  const [dup] = await pool.query(`SELECT claimed_at FROM ${tables.tx} WHERE trx_id = ?`, [`${RUN}Z0`]);
  assert.equal(dup.claimed_at, null, 'the later duplicate stays unlinked for review');
});

test('payment requests can be listed newest first (dashboard)', async (t) => {
  if (!dbOk) return t.skip();
  const res = await app.inject({ method: 'GET', url: '/api/payment-intents?order=desc&limit=5', headers: API });
  const ids = res.json().data.map((i) => i.id);
  assert.equal(ids.length, 5);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
});
