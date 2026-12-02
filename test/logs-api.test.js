// Log viewer endpoints: filters, shop isolation, anonymised platform staff, developer scope, CSV, chain check.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');

let P;
let A;
let B;
let root;
let rootSecret;
let ownerA;
let dbOk = true;

let lastStep = 0;
function nextCode() {
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max(lastStep + 1, now - 1);
  if (step > now + 1) throw new Error('no unused TOTP step left in the window');
  lastStep = step;
  return totpAt(rootSecret, step);
}
const idem = () => ({ 'idempotency-key': `idem-${Math.random().toString(36).slice(2)}-${Date.now()}` });

before(async () => {
  try {
    P = await startPlatform(`zzlg_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'shop-a');
  const mb = await P.merchant('Shop B', 'shop-b');
  A = { m: ma, acct: await P.account(ma.id, SHOP_QR_USD), key: await P.key(ma.id) };
  B = { m: mb, acct: await P.account(mb.id, makeKhqr('125101107900011', 'SHOP B')), key: await P.key(mb.id) };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  rootSecret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: nextCode() });
  root = await P.session(su.email, 'Root-password-123', { totpCode: nextCode() });
  ownerA = await P.session(ma.ownerUser.email, ma.ownerTemp, { newPassword: 'Owner-password-123' });
});

after(async () => {
  if (dbOk) await P.close();
});

test('superadmin filters the change log', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.send('PATCH', `/merchants/${A.m.id}`, { name: 'Shop A1' })).statusCode, 200);
  assert.equal((await root.send('PATCH', `/merchants/${B.m.id}`, { name: 'Shop B1' })).statusCode, 200);
  const res = await root.get(`/logs/changes?merchant_id=${A.m.id}&action=merchant.update`);
  assert.equal(res.statusCode, 200, res.body);
  const rows = res.json().data;
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => r.merchant_id === A.m.id && r.action === 'merchant.update'));
  assert.deepEqual(rows[0].changes.name, ['Shop A', 'Shop A1']);
  assert.ok((await root.get(`/logs/changes?q=${A.m.code}`)).json().data.some((r) => r.action === 'merchant.update'));
  const [newest] = (await root.get('/logs/changes?limit=1')).json().data;
  const [older] = (await root.get(`/logs/changes?limit=1&before_id=${newest.id}`)).json().data;
  assert.ok(older.id < newest.id);
});

test('shops see only their own logs, with platform staff anonymised', async (t) => {
  if (!dbOk) return t.skip();
  const res = await ownerA.get(`/m/${A.m.id}/logs/changes?action=merchant.update`);
  assert.equal(res.statusCode, 200, res.body);
  const [row] = res.json().data;
  assert.equal(row.actor, 'ผู้ดูแลแพลตฟอร์ม');
  assert.equal(row.ip, null);
  assert.equal(row.actor_id, null);
  assert.equal((await ownerA.get(`/m/${B.m.id}/logs/changes`)).statusCode, 404);
});

test("shops never see the superadmin's page views", async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.get(`/m/${A.m.id}/summary`)).statusCode, 200);
  await P.requestLog.flush();
  assert.ok((await P.requestLog.list({ merchantId: A.m.id, actorId: P.superadmin.id })).length >= 1, 'the view was logged');
  const res = await ownerA.get(`/m/${A.m.id}/logs/requests?limit=500`);
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(res.json().data.length >= 1);
  assert.ok(!res.json().data.some((r) => r.actor_id === P.superadmin.id));
});

test('developers see only API and webhook requests', async (t) => {
  if (!dbOk) return t.skip();
  const made = await ownerA.send('POST', `/m/${A.m.id}/users`, { email: 'dev@shop-a.test', name: 'Dev', role: 'developer' });
  assert.equal(made.statusCode, 201, made.body);
  const dev = await P.session('dev@shop-a.test', made.json().temporary_password, { newPassword: 'Dev-password-123' });
  assert.equal((await P.call(A.key, 'GET', '/v1/ping')).statusCode, 200);
  assert.equal((await dev.get(`/m/${A.m.id}/logs/changes`)).statusCode, 403);
  const res = await dev.get(`/m/${A.m.id}/logs/requests`);
  assert.equal(res.statusCode, 200, res.body);
  const rows = res.json().data;
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => r.kind === 'api' || r.kind === 'webhook_out'), JSON.stringify(rows.map((r) => r.kind)));
});

test('CSV exports are logged and formula-safe', async (t) => {
  if (!dbOk) return t.skip();
  const c = await P.call(A.key, 'POST', '/v1/payments', { amount: '2.00', currency: 'USD' }, { headers: idem() });
  assert.equal(c.statusCode, 201, c.body);
  const cancel = await root.send('POST', `/m/${A.m.id}/payments/${c.json().data.id}/cancel`, { reason: '=HYPERLINK("http://x")' });
  assert.equal(cancel.statusCode, 200, cancel.body);
  const csv = await root.get(`/logs/changes.csv?merchant_id=${A.m.id}`);
  assert.equal(csv.statusCode, 200);
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8');
  assert.ok(csv.body.includes(`"'=HYPERLINK(""http://x"")"`), csv.body.split('\r\n').find((l) => l.includes('HYPERLINK')));
  const [row] = await P.audit.list({ action: 'logs.export' });
  assert.equal(row.details.kind, 'changes');
  const reqCsv = await ownerA.get(`/m/${A.m.id}/logs/requests.csv`);
  assert.equal(reqCsv.statusCode, 200);
  assert.ok(reqCsv.body.split('\r\n')[0].includes('path'));
});

test('verify reports a healthy chain and logs the check', async (t) => {
  if (!dbOk) return t.skip();
  const res = await root.send('POST', '/logs/verify');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().data.ok, true);
  assert.ok((await P.audit.list({ action: 'audit.verified' })).length >= 1);
  assert.equal((await ownerA.send('POST', '/logs/verify')).json().error, 'forbidden');
});

test('shop search cannot reveal hidden platform-staff fields', async (t) => {
  if (!dbOk) return t.skip();
  const byEmail = (await ownerA.get(`/m/${A.m.id}/logs/changes?q=${encodeURIComponent(P.superadmin.email)}`)).json().data;
  assert.ok(!byEmail.some((r) => r.actor === 'ผู้ดูแลแพลตฟอร์ม'), JSON.stringify(byEmail));
  const byId = (await ownerA.get(`/m/${A.m.id}/logs/changes?actor_type=user&actor_id=${P.superadmin.id}`)).json().data;
  assert.equal(byId.length, 0, JSON.stringify(byId));
  const all = (await ownerA.get(`/m/${A.m.id}/logs/changes`)).json().data;
  assert.ok(all.some((r) => r.actor === 'ผู้ดูแลแพลตฟอร์ม'), 'platform rows are still listed, anonymised');
});
