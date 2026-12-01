// Integration test against the MariaDB in .env, using throw-away tables (zztest_<pid>_*) that are dropped at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_TABLE_PREFIX = `zztest_${process.pid}_`;
process.env.API_TOKEN = 'test-api-token';
process.env.INGEST_TOKEN = 'test-ingest-token';

const { config, tableNames } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { migrate } = await import('../src/schema.js');
const { Repo } = await import('../src/repo.js');
const { Doorbell } = await import('../src/doorbell.js');
const { IngestPipeline } = await import('../src/pipeline.js');
const { buildApi } = await import('../src/api.js');
const { default: pino } = await import('pino');

const tables = tableNames();
const pool = createPool({ ...config.db, poolSize: 5 });
const logger = pino({ level: 'silent' });
let app;
let dbOk = true;

const API = { authorization: 'Bearer test-api-token' };
const INGEST = { authorization: 'Bearer test-ingest-token' };
const RUN = String(Date.now()).slice(-8); // unique trx ids per run
const trx = (n) => `${RUN}${String(n).padStart(4, '0')}`;
const abaText = (n, amount = '1.00') =>
  `$${amount} paid by TEST USER (*001) on Nov 30, 05:02 PM via ABA PAY at TEST SHOP. Trx. ID: ${trx(n)}, APV: 123456.`;
const ingest = (n, amount) => app.inject({ method: 'POST', url: '/api/ingest', headers: INGEST, payload: { text: abaText(n, amount) } });
const get = (url) => app.inject({ method: 'GET', url, headers: API });
const claim = (payload) => app.inject({ method: 'POST', url: '/api/transactions/claim', headers: API, payload });
const later = (ms, fn) => new Promise((r) => setTimeout(r, ms)).then(fn);

before(async () => {
  try {
    await migrate(pool, tables);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping integration tests: ${err.message}`);
    return;
  }
  const repo = new Repo(pool, { tables, tzOffsetMinutes: config.db.tzOffsetMinutes });
  const doorbell = new Doorbell();
  const pipeline = new IngestPipeline({ repo, doorbell, logger, tzOffsetMinutes: config.aba.tzOffsetMinutes });
  app = buildApi({ config, repo, pipeline, doorbell, logger });
  await app.ready();
});

after(async () => {
  await app?.close();
  if (dbOk) await pool.query(`DROP TABLE IF EXISTS ${tables.tx}, ${tables.unparsed}`);
  await pool.end();
});

test('auth is required', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await app.inject({ method: 'GET', url: '/api/transactions' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/transactions', headers: INGEST })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ingest', headers: API, payload: { text: 'x' } })).statusCode, 401);
});

test('ingest stores once; repeats are duplicates', async (t) => {
  if (!dbOk) return t.skip();
  const first = (await ingest(1)).json();
  assert.equal(first.status, 'inserted');
  assert.equal(first.trxId, trx(1));
  assert.equal((await ingest(1)).json().status, 'duplicate');
});

test('concurrent burst with duplicates -> every trx stored exactly once', async (t) => {
  if (!dbOk) return t.skip();
  const ids = Array.from({ length: 60 }, (_, i) => 100 + (i % 20)); // 20 unique, each 3x
  const res = await Promise.all(ids.map((n) => ingest(n)));
  const statuses = res.map((r) => r.json().status);
  assert.equal(statuses.filter((s) => s === 'inserted').length, 20);
  assert.equal(statuses.filter((s) => s === 'duplicate').length, 40);
  const [{ n }] = await pool.query(`SELECT COUNT(*) AS n FROM ${tables.tx} WHERE trx_id LIKE ?`, [`${RUN}01%`]);
  assert.equal(n, 20);
});

test('cursor feed returns every row once, in order', async (t) => {
  if (!dbOk) return t.skip();
  const seen = [];
  let after = 0;
  for (;;) {
    const body = (await get(`/api/transactions?after_id=${after}&limit=7`)).json();
    if (!body.data.length) break;
    seen.push(...body.data.map((r) => r.id));
    after = body.next_after_id;
  }
  assert.equal(seen.length, 21);
  assert.equal(new Set(seen).size, 21);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));

  const row = (await get(`/api/transactions/${trx(1)}`)).json().data;
  assert.equal(row.amount, '1.00');
  assert.equal(row.currency, 'USD');
  assert.equal(row.payer_name, 'TEST USER');
  assert.equal(row.paid_at.slice(5, 16), '11-30T17:02');
  assert.match(row.received_at, /\+07:00$/);
  assert.equal((await get('/api/transactions/000000')).statusCode, 404);
});

test('long-poll answers as soon as a new transaction is stored', async (t) => {
  if (!dbOk) return t.skip();
  const { next_after_id: cursor } = (await get('/api/transactions?after_id=0&limit=500')).json();
  const started = Date.now();
  const [res] = await Promise.all([
    get(`/api/transactions?after_id=${cursor}&wait=10`),
    later(400, () => ingest(200, '2.00')),
  ]);
  const elapsed = Date.now() - started;
  const body = res.json();
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].trx_id, trx(200));
  assert.ok(elapsed < 3000, `long-poll took ${elapsed}ms`);

  const idle = Date.now();
  const empty = (await get(`/api/transactions?after_id=${body.next_after_id}&wait=1`)).json();
  assert.deepEqual(empty.data, []);
  assert.ok(Date.now() - idle >= 900);
});

test('claim by trx_id is one-time and idempotent per ref', async (t) => {
  if (!dbOk) return t.skip();
  const a = await claim({ trx_id: trx(1), ref: `order-A-${RUN}` });
  assert.equal(a.statusCode, 200);
  assert.equal(a.json().already_claimed, false);
  assert.equal(a.json().data.claimed, true);

  const retry = await claim({ trx_id: trx(1), ref: `order-A-${RUN}` });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().already_claimed, true);

  const other = await claim({ trx_id: trx(1), ref: `order-B-${RUN}` });
  assert.equal(other.statusCode, 409);
  assert.equal(other.json().error, 'already_claimed');

  const reuseRef = await claim({ trx_id: trx(100), ref: `order-A-${RUN}` });
  assert.equal(reuseRef.statusCode, 409);
  assert.equal(reuseRef.json().error, 'ref_already_used');

  assert.equal((await claim({ trx_id: '999999999', ref: `x-${RUN}` })).statusCode, 404);
});

test('claim by amount waits for the payment to arrive', async (t) => {
  if (!dbOk) return t.skip();
  const started = Date.now();
  const [res] = await Promise.all([
    claim({ amount: 7.77, currency: 'usd', ref: `order-777-${RUN}`, wait: 10 }),
    later(400, () => ingest(300, '7.77')),
  ]);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().data.trx_id, trx(300));
  assert.ok(Date.now() - started < 3000);
  // the only $7.77 payment is taken now
  assert.equal((await claim({ amount: '7.77', currency: 'USD', ref: `order-778-${RUN}` })).statusCode, 404);
});

test('10 concurrent claims for one payment -> exactly one wins', async (t) => {
  if (!dbOk) return t.skip();
  await ingest(400, '3.33');
  const res = await Promise.all(
    Array.from({ length: 10 }, (_, i) => claim({ amount: '3.33', currency: 'USD', ref: `race-${i}-${RUN}` })),
  );
  const codes = res.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, 404, 404, 404, 404, 404, 404, 404, 404, 404]);
});

test('unrecognised text is kept in aba_unparsed; bad input is rejected', async (t) => {
  if (!dbOk) return t.skip();
  const r = await app.inject({ method: 'POST', url: '/api/ingest', headers: INGEST, payload: { text: `hello ${RUN}` } });
  assert.equal(r.json().status, 'unparsed');
  const [{ n }] = await pool.query(`SELECT COUNT(*) AS n FROM ${tables.unparsed} WHERE raw_text = ?`, [`hello ${RUN}`]);
  assert.equal(n, 1);

  assert.equal((await get('/api/transactions?currency=EUR')).statusCode, 400);
  assert.equal((await get('/api/transactions?wait=999')).statusCode, 400);
  assert.equal((await claim({ ref: 'x' })).statusCode, 400);
  assert.equal((await claim({ amount: '1.999', currency: 'USD', ref: 'x' })).statusCode, 400);
});

test('health: public answer has no internals; details need the API token', async (t) => {
  if (!dbOk) return t.skip();
  const pub = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(pub.statusCode, 200);
  assert.deepEqual(pub.json(), { ok: true });
  const full = (await app.inject({ method: 'GET', url: '/health', headers: API })).json();
  assert.equal(full.db, 'up');
  assert.ok(full.pipeline && full.telegram);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/' })).json(), { ok: true, service: 'aba-payments' });
});

test('admin page: served with a nonce CSP, no data inside; feed can list newest first', async (t) => {
  if (!dbOk) return t.skip();
  const page = await app.inject({ method: 'GET', url: '/admin' });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers['content-security-policy'])?.[1];
  assert.ok(nonce, 'CSP has a script nonce');
  assert.equal((page.body.match(/<script\b/g) || []).length, (page.body.match(new RegExp(`<script[^>]*nonce="${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}"`, 'g')) || []).length, 'every script carries the nonce');
  assert.doesNotMatch(page.body, / style="/, 'no inline style attributes (blocked by CSP)');
  assert.doesNotMatch(page.body, /trx_id":"\d/, 'no transaction data embedded');

  const desc = (await get('/api/transactions?order=desc&limit=3')).json();
  const ids = desc.data.map((r) => r.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
  assert.equal(desc.next_after_id, Math.max(...ids));
});
