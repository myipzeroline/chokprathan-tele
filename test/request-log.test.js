// Request log: one row per HTTP request (console, API, pay page), batched, bounded, purged, no secrets.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';

const { startPlatform, SHOP_QR_USD } = await import('./helpers/platform.js');
const { RequestLog } = await import('../src/request-log.js');
const { config } = await import('../src/config.js');
const { toDbTime } = await import('../src/time.js');

const logger = pino({ level: 'silent' });
const tz = config.db.tzOffsetMinutes;
let P;
let A;
let dbOk = true;

before(async () => {
  try {
    P = await startPlatform(`zzrl_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const m = await P.merchant('Shop A', 'shop-a');
  A = { m, acct: await P.account(m.id, SHOP_QR_USD), key: await P.key(m.id) };
});

after(async () => {
  if (dbOk) await P.close();
});

const idem = () => ({ 'idempotency-key': `idem-${Math.random().toString(36).slice(2)}-${Date.now()}` });
const allRows = () => P.pool.query(`SELECT * FROM ${P.tables.requestLog} ORDER BY id`);
const entry = (path = '/v1/ping') => ({
  at: new Date(), requestId: 'manual', kind: 'api', method: 'GET', path, status: 200, durationMs: 1, ip: null, userAgent: null,
  actorType: null, actorId: null, actorLabel: null, merchantId: null, errorCode: null, summary: null, background: false,
});

test('signed API calls are logged with key, merchant and summary', async (t) => {
  if (!dbOk) return t.skip();
  const res = await P.call(A.key, 'POST', '/v1/payments', { amount: '1.00', currency: 'USD' }, { headers: idem() });
  assert.equal(res.statusCode, 201, res.body);
  await P.requestLog.flush();
  const row = (await P.requestLog.list({ merchantId: A.m.id, kinds: ['api'] })).find((r) => r.request_id === res.headers['x-request-id']);
  assert.ok(row, 'row for this request');
  assert.equal(row.method, 'POST');
  assert.equal(row.path, '/v1/payments');
  assert.equal(row.status, 201);
  assert.equal(row.actor_type, 'api_key');
  assert.equal(row.actor, A.key.keyId);
  assert.match(row.summary, /^order \S+ \d+\.\d{2} USD created$/);
  assert.ok(row.duration_ms >= 0);
});

test('rejected API calls keep the reason', async (t) => {
  if (!dbOk) return t.skip();
  const res = await P.call({ ...A.key, secret: 'sk_wrong' }, 'GET', '/v1/ping');
  assert.equal(res.statusCode, 401);
  await P.requestLog.flush();
  const [row] = await P.requestLog.list({ q: res.headers['x-request-id'] });
  assert.equal(row.status, 401);
  assert.equal(row.error_code, 'bad_signature');
  assert.equal(row.actor, A.key.keyId);
  assert.equal(row.merchant_id, A.m.id, 'the shop can see calls made with its key');
});

test('a flood of bad signatures with a known key id cannot fill the shop API log', async (t) => {
  if (!dbOk) return t.skip();
  const wrong = { ...A.key, secret: 'sk_wrong' };
  const ids = [];
  for (let i = 0; i < 40; i++) ids.push((await P.call(wrong, 'GET', '/v1/ping')).headers['x-request-id']);
  await P.requestLog.flush();
  const all = (await P.requestLog.list({ kinds: ['api'], limit: 500 })).filter((r) => ids.includes(r.request_id));
  assert.equal(all.length, 40, 'every refusal is in the platform log');
  const shop = all.filter((r) => r.merchant_id === A.m.id);
  assert.ok(shop.length > 0 && shop.length <= 20, `rows in the shop's log: ${shop.length}`);
  assert.ok(all.every((r) => r.error_code === 'bad_signature'));
});

test('console requests carry the user; background refreshes are flagged', async (t) => {
  if (!dbOk) return t.skip();
  const s = await P.session(A.m.ownerUser.email, A.m.ownerTemp, { newPassword: 'Owner-password-123' });
  const res = await s.get('/me', { headers: { 'x-background': '1' } });
  assert.equal(res.statusCode, 200);
  await P.requestLog.flush();
  const id = res.headers['x-request-id'];
  assert.equal((await P.requestLog.list({ q: id })).length, 0, 'hidden by default');
  const [row] = await P.requestLog.list({ q: id, includeBackground: true });
  assert.equal(row.kind, 'console');
  assert.equal(row.actor_type, 'user');
  assert.equal(row.actor_id, s.user.id);
  assert.equal(row.merchant_id, A.m.id);
  assert.equal(row.background, true);
});

test('health checks and static assets are not logged', async (t) => {
  if (!dbOk) return t.skip();
  await P.app.inject({ method: 'GET', url: '/health' });
  await P.app.inject({ method: 'GET', url: '/admin/assets/app.css' });
  await P.requestLog.flush();
  const rows = await allRows();
  assert.ok(rows.length > 0);
  assert.ok(!rows.some((r) => r.path.startsWith('/health') || r.path.startsWith('/admin/assets/')));
});

test('no secrets, cookies or bodies are stored', async (t) => {
  if (!dbOk) return t.skip();
  const s = await P.session(A.m.ownerUser.email, 'Owner-password-123');
  await P.call(A.key, 'GET', '/v1/ping');
  await P.call(A.key, 'GET', '/v1/accounts');
  await P.requestLog.flush();
  const dump = JSON.stringify(await allRows());
  assert.ok(!dump.includes('Owner-password-123'), 'password');
  assert.ok(!dump.includes(s.cookie.split('=')[1]), 'session cookie');
  assert.ok(!dump.includes('v1='), 'request signature');
  assert.ok(!dump.includes(A.key.secret), 'API secret');
});

test('pay page views belong to the merchant', async (t) => {
  if (!dbOk) return t.skip();
  const created = await P.call(A.key, 'POST', '/v1/payments', { amount: '2.00', currency: 'USD' }, { headers: idem() });
  const page = await P.app.inject({ method: 'GET', url: `/pay/${created.json().data.id}` });
  assert.equal(page.statusCode, 200);
  await P.requestLog.flush();
  const [row] = await P.requestLog.list({ q: page.headers['x-request-id'] });
  assert.equal(row.kind, 'pay');
  assert.equal(row.merchant_id, A.m.id);
});

test('a database outage never blocks and the queue stays bounded', async () => {
  const failing = new RequestLog({
    pool: { query: () => Promise.reject(new Error('database down')) },
    tables: { requestLog: 'x' }, logger, tzOffsetMinutes: tz, maxQueue: 100, flushMs: 60_000,
  });
  for (let i = 0; i < 150; i++) failing.add(entry());
  await failing.flush();
  assert.ok(failing.queued <= 100, `queued ${failing.queued}`);
  assert.ok(failing.dropped >= 50, `dropped ${failing.dropped}`);
});

test('only signed-in console users can mark requests as background refreshes', async (t) => {
  if (!dbOk) return t.skip();
  const bg = { 'x-background': '1' };
  const api = await P.call(A.key, 'GET', '/v1/ping', undefined, { headers: bg });
  const pay = await P.app.inject({ method: 'GET', url: '/pay/nothing-here', headers: bg });
  const anon = await P.app.inject({ method: 'GET', url: '/admin/api/me', headers: bg });
  await P.requestLog.flush();
  const rows = await P.requestLog.list({ includeBackground: true, limit: 500 });
  for (const res of [api, pay, anon]) {
    const row = rows.find((r) => r.request_id === res.headers['x-request-id']);
    assert.ok(row, `row for ${res.headers['x-request-id']}`);
    assert.equal(row.background, false, row.path);
  }
});

test('a slow database outage never stacks up flushes', async () => {
  let attempts = 0;
  const pool = { query: () => { attempts++; return new Promise((_, reject) => setTimeout(() => reject(new Error('pool timeout')), 30)); } };
  const rl = new RequestLog({ pool, tables: { requestLog: 'x' }, logger, tzOffsetMinutes: tz, flushMs: 60_000 });
  rl.add(entry());
  await Promise.all(Array.from({ length: 20 }, () => rl.flush()));
  assert.ok(attempts <= 2, `write attempts ${attempts}`);
  assert.equal(rl.queued, 1, 'the row waits for the next tick');
});

test('a request whose client hangs up before the answer is still logged', async () => {
  const { default: Fastify } = await import('fastify');
  const http = await import('node:http');
  const { registerRequestLogging } = await import('../src/request-log.js');
  const rows = [];
  const app = Fastify();
  registerRequestLogging(app, { requestLog: { add: (e) => rows.push(e) } });
  let handled;
  const done = new Promise((r) => { handled = r; });
  app.get('/admin/api/slow', async () => {
    await new Promise((r) => setTimeout(r, 300));
    setImmediate(handled);
    return { ok: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const req = http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/admin/api/slow' });
    req.on('error', () => {});
    await new Promise((r) => setTimeout(r, 80));
    req.destroy();
    await done;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(rows.length, 1, 'one row');
    assert.equal(rows[0].path, '/admin/api/slow');
    assert.equal(rows[0].errorCode, 'client_closed');
    assert.equal(rows[0].status, 200, 'what the server answered');
  } finally {
    await app.close();
  }
});

test('purge removes rows past the retention', async (t) => {
  if (!dbOk) return t.skip();
  await P.pool.query(
    `INSERT INTO ${P.tables.requestLog} (at, kind, method, path) VALUES (?, 'api', 'GET', '/old'), (?, 'api', 'GET', '/fresh')`,
    [toDbTime(new Date(Date.now() - 200 * 86_400_000), tz), toDbTime(new Date(), tz)],
  );
  assert.equal(await P.requestLog.purge(180), 1);
  const paths = (await allRows()).map((r) => r.path);
  assert.ok(!paths.includes('/old'));
  assert.ok(paths.includes('/fresh'));
});

test('stop flushes what is queued', async (t) => {
  if (!dbOk) return t.skip();
  const rl = new RequestLog({ pool: P.pool, tables: P.tables, logger, tzOffsetMinutes: tz, flushMs: 60_000 });
  rl.start();
  for (const path of ['/s1', '/s2', '/s3']) rl.add(entry(path));
  await rl.stop();
  const paths = (await allRows()).map((r) => r.path);
  assert.ok(['/s1', '/s2', '/s3'].every((p) => paths.includes(p)));
});
