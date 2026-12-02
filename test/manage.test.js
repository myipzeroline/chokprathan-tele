// Self-service and superadmin management: generated shop codes, permissions, account edits, 2FA reset,
// shop settings, payment corrections. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';

const { startPlatform, SHOP_QR_USD, makeKhqr, later } = await import('./helpers/platform.js');
const { signWebhook } = await import('../src/webhook.js');
const { config } = await import('../src/config.js');
const { MerchantService, newMerchantCode } = await import('../src/merchants.js');
const { permissionsOf } = await import('../src/rbac.js');
const { totpAt } = await import('../src/security.js');
const { toDbTime } = await import('../src/time.js');
const { crc16 } = await import('../src/khqr.js');

const logger = pino({ level: 'silent' });
const tz = config.db.tzOffsetMinutes;
const CODE_RE = /^M[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{7}$/;
let P;
let A;
let B;
let root;
let rootSecret;
let dbOk = true;

// webhook deliveries go to this stub (tests swap it to hold or inspect requests)
const delivered = [];
let webhookStub = async (url, init) => {
  delivered.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  return { ok: true, status: 200 };
};
const idem = () => ({ 'idempotency-key': `idem-${Math.random().toString(36).slice(2)}-${Date.now()}` });

// TOTP codes are single-use and only valid for now-1..now+1: hand them out in increasing order.
let lastStep = 0;
function nextCode() {
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max(lastStep + 1, now - 1);
  if (step > now + 1) throw new Error('no unused TOTP step left in the window');
  lastStep = step;
  return totpAt(rootSecret, step);
}

before(async () => {
  try {
    P = await startPlatform(`zzmn_${process.pid}_`, { fetchImpl: (url, init) => webhookStub(url, init) });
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
  const enabled = await first.send('POST', '/me/totp/enable', { code: nextCode() });
  if (enabled.statusCode !== 200) throw new Error(`2FA setup failed: ${enabled.body}`);
  root = await P.session(su.email, 'Root-password-123', { totpCode: nextCode() });
});

after(async () => {
  if (dbOk) await P.close();
});

// ---------- shop codes and permissions ----------

test('merchant codes are M plus 7 unambiguous characters', () => {
  for (let i = 0; i < 2000; i++) assert.match(newMerchantCode(), CODE_RE);
  assert.equal(newMerchantCode(() => 0), 'M2222222');
});

test('creating a shop assigns a code; collisions are retried', async (t) => {
  if (!dbOk) return t.skip();
  const res = await root.send('POST', '/merchants', { name: 'Shop C', owner_email: 'c@shop.test', owner_name: 'C' });
  assert.equal(res.statusCode, 201, res.body);
  assert.match(res.json().data.code, CODE_RE);

  const make = (newCode) => new MerchantService({
    pool: P.pool, tables: P.tables, vault: P.vault, tzOffsetMinutes: tz, logger, audit: P.audit, users: P.users, newCode,
  });
  const d = await make(() => 'M2222222').create({ name: 'Shop D', owner: { email: 'd@shop.test', name: 'D' } }, P.superadmin);
  assert.equal(d.merchant.code, 'M2222222');
  const queue = ['M2222222', 'M2222222', 'M3333333'];
  const e = await make(() => queue.shift()).create({ name: 'Shop E', owner: { email: 'e@shop.test', name: 'E' } }, P.superadmin);
  assert.equal(e.merchant.code, 'M3333333');
});

test('the old code field is refused', async (t) => {
  if (!dbOk) return t.skip();
  const res = await root.send('POST', '/merchants', { name: 'Shop F', code: 'shop-f', owner_email: 'f@shop.test', owner_name: 'F' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'invalid_request');
});

test('role defaults include the new permissions', () => {
  const has = (role, p) => permissionsOf({ role }).has(p);
  assert.ok(has('manager', 'payments.manage') && has('manager', 'api_logs.view') && !has('manager', 'merchant.manage'));
  assert.ok(has('developer', 'api_logs.view') && !has('developer', 'payments.manage'));
  for (const p of ['merchant.manage', 'payments.manage', 'api_logs.view']) assert.ok(has('owner', p), p);
  for (const p of ['merchant.manage', 'payments.manage', 'api_logs.view']) assert.ok(!has('viewer', p), p);
});

// ---------- accounts: profile, email, 2FA reset, logout ----------

const owners = new Map();
async function ownerOf(X) {
  if (!owners.has(X.m.id)) owners.set(X.m.id, await P.session(X.m.ownerUser.email, X.m.ownerTemp, { newPassword: 'Owner-password-123' }));
  return owners.get(X.m.id);
}
async function staff(X, email, role) {
  const r = await (await ownerOf(X)).send('POST', `/m/${X.m.id}/users`, { email, name: email.split('@')[0], role });
  assert.equal(r.statusCode, 201, r.body);
  const s = await P.session(email, r.json().temporary_password, { newPassword: 'Staff-password-123' });
  return { id: r.json().data.id, email, s };
}
let a1;
let mgrA;

test('owners reset staff 2FA within their shop only', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  a1 = await staff(A, 'a1@shop-a.test', 'viewer');
  mgrA = await staff(A, 'mgr@shop-a.test', 'manager');
  const secret = (await a1.s.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await a1.s.send('POST', '/me/totp/enable', { code: totpAt(secret, Math.floor(Date.now() / 30_000)) })).statusCode, 200);

  const reset = await owner.send('POST', `/m/${A.m.id}/users/${a1.id}/reset-2fa`, {});
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal((await P.users.getById(a1.id)).totp_enabled, 0);
  assert.equal((await a1.s.get('/me')).statusCode, 401, 'signed out everywhere');

  assert.equal((await owner.send('POST', `/m/${A.m.id}/users/${B.m.ownerUser.id}/reset-2fa`, {})).statusCode, 404);
  assert.equal((await owner.send('POST', `/m/${B.m.id}/users/${B.m.ownerUser.id}/reset-2fa`, {})).statusCode, 404);
  const asManager = await mgrA.s.send('POST', `/m/${A.m.id}/users/${a1.id}/reset-2fa`, {});
  assert.equal(asManager.statusCode, 403);
  assert.equal(asManager.json().error, 'forbidden');
  const self = await owner.send('POST', `/m/${A.m.id}/users/${A.m.ownerUser.id}/reset-2fa`, {});
  assert.equal(self.statusCode, 403);
  assert.equal(self.json().error, 'self_change');
  assert.equal((await root.send('POST', `/m/${A.m.id}/users/${a1.id}/reset-2fa`, { reason: 'lost phone' })).statusCode, 200);
  assert.equal((await root.send('POST', `/m/${A.m.id}/users/${P.superadmin.id}/reset-2fa`, {})).statusCode, 404);
});

test('2FA reset is logged with its reason', async (t) => {
  if (!dbOk) return t.skip();
  const [row] = await P.audit.list({ action: 'user.reset_2fa' });
  assert.equal(row.reason, 'lost phone');
  assert.equal(row.target, 'a1@shop-a.test');
});

test('staff email edits are unique, sign the user out and are logged', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const s = await P.session(a1.email, 'Staff-password-123');
  const taken = await owner.send('PATCH', `/m/${A.m.id}/users/${a1.id}`, { email: B.m.ownerUser.email });
  assert.equal(taken.statusCode, 409);
  assert.equal(taken.json().error, 'email_taken');
  const ok = await owner.send('PATCH', `/m/${A.m.id}/users/${a1.id}`, { email: 'a1-new@shop-a.test' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.email, 'a1-new@shop-a.test');
  assert.equal((await s.get('/me')).statusCode, 401);
  const row = (await P.audit.list({ action: 'user.update' })).find((r) => r.changes?.email);
  assert.deepEqual(row.changes.email, ['a1@shop-a.test', 'a1-new@shop-a.test']);
  a1.email = 'a1-new@shop-a.test';
});

test('changing my own email needs my password and 2FA code', async (t) => {
  if (!dbOk) return t.skip();
  const other = await P.app.inject({ method: 'POST', url: '/admin/api/login', payload: { email: P.superadmin.email, password: 'Root-password-123' } });
  const otherCookie = other.headers['set-cookie'].split(';')[0];
  const meOther = () => P.app.inject({ method: 'GET', url: '/admin/api/me', headers: { cookie: otherCookie } });
  assert.equal((await meOther()).json().error, 'mfa_required');

  const wrong = await root.send('POST', '/me/email', { email: 'root2@example.com', password: 'nope', code: '000000' });
  assert.equal(wrong.json().error, 'wrong_password');
  const noCode = await root.send('POST', '/me/email', { email: 'root2@example.com', password: 'Root-password-123' });
  assert.equal(noCode.json().error, 'invalid_code');
  const ok = await root.send('POST', '/me/email', { email: 'root2@example.com', password: 'Root-password-123', code: nextCode() });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.email, 'root2@example.com');

  assert.equal((await root.get('/me')).statusCode, 200, 'this session stays');
  assert.equal((await meOther()).json().error, 'unauthorized', 'other sessions are signed out');
  const login = await P.app.inject({ method: 'POST', url: '/admin/api/login', payload: { email: 'root2@example.com', password: 'Root-password-123' } });
  assert.equal(login.json().mfa_required, true, 'the new email signs in');
  const oldLogin = await P.app.inject({ method: 'POST', url: '/admin/api/login', payload: { email: P.superadmin.email, password: 'Root-password-123' } });
  assert.equal(oldLogin.json().error, 'invalid_credentials');
  const [row] = await P.audit.list({ action: 'user.email_change' });
  assert.deepEqual(row.changes.email, [P.superadmin.email, 'root2@example.com']);
});

test('my name can be changed and logout is logged', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const renamed = await owner.send('PATCH', '/me', { name: 'New Name' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().data.name, 'New Name');
  const a2 = await staff(A, 'a2@shop-a.test', 'viewer');
  assert.equal((await a2.s.send('POST', '/logout')).statusCode, 200);
  const rows = await P.audit.list({ action: 'logout' });
  assert.ok(rows.some((r) => r.actor_id === a2.id));
});

// ---------- shop settings: name, QR, API keys ----------

test('owners rename their shop; managers cannot; other shops are hidden', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const ok = await owner.send('PATCH', `/m/${A.m.id}`, { name: 'Shop A2' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.name, 'Shop A2');
  const [row] = await P.audit.list({ action: 'merchant.update', merchantId: A.m.id });
  assert.deepEqual(row.changes.name, ['Shop A', 'Shop A2']);
  assert.equal((await mgrA.s.send('PATCH', `/m/${A.m.id}`, { name: 'X' })).statusCode, 403);
  assert.equal((await owner.send('PATCH', `/m/${B.m.id}`, { name: 'X' })).statusCode, 404);
});

test('a QR can be replaced only by the same ABA account', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const url = `/m/${A.m.id}/accounts/${A.acct.id}`;
  const renamed = await owner.send('PATCH', url, { khqr: makeKhqr('125101107135177', 'NEW NAME') });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().data.khqr_name, 'NEW NAME');
  const [row] = await P.audit.list({ action: 'account.replace_qr' });
  assert.deepEqual(row.changes.khqr_name, ['BOU BIBI', 'NEW NAME']);
  const other = await owner.send('PATCH', url, { khqr: makeKhqr('125101107999999', 'X') });
  assert.equal(other.statusCode, 409);
  assert.equal(other.json().error, 'different_account');
  assert.equal((await owner.send('PATCH', url, { khqr: SHOP_QR_USD })).statusCode, 200, 'back to the printed QR');
});

test('a QR cannot be replaced while a payment request is payable', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const url = `/m/${A.m.id}/accounts/${A.acct.id}`;
  const created = await P.call(A.key, 'POST', '/v1/payments', { amount: '3.00', currency: 'USD' }, { headers: idem() });
  assert.equal(created.statusCode, 201, created.body);
  const renamed = makeKhqr('125101107135177', 'NEW NAME'); // same ABA account, another name on the QR
  const blocked = await owner.send('PATCH', url, { khqr: renamed });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, 'pending_payments');
  assert.equal((await owner.send('PATCH', url, { khqr: SHOP_QR_USD })).statusCode, 200, 'saving the same QR changes nothing');
  await P.pool.query(`UPDATE ${P.tables.intents} SET expires_at = ? WHERE public_id = ?`,
    [toDbTime(new Date(Date.now() - 2 * 3_600_000), tz), created.json().data.id]);
  await P.intents.expireStale();
  assert.equal((await owner.send('PATCH', url, { khqr: renamed })).statusCode, 200);
  assert.equal((await owner.send('PATCH', url, { khqr: SHOP_QR_USD })).statusCode, 200, 'back to the printed QR');
});

test('API key edits take effect', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const k = await P.key(A.m.id);
  const url = `/m/${A.m.id}/api-keys/${k.id}`;
  const locked = await root.send('PATCH', url, { ip_allowlist: ['10.9.9.9'] });
  assert.equal(locked.statusCode, 200, locked.body);
  assert.deepEqual(locked.json().data.ip_allowlist, ['10.9.9.9']);
  const refused = await P.call(k, 'GET', '/v1/ping');
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.json().error, 'ip_not_allowed');
  const open = await root.send('PATCH', url, { ip_allowlist: [], name: 'renamed' });
  assert.equal(open.json().data.name, 'renamed');
  assert.equal((await P.call(k, 'GET', '/v1/ping')).statusCode, 200);
  const [row] = await P.audit.list({ action: 'api_key.update' });
  assert.deepEqual(row.changes.name, ['test', 'renamed']);
  await owner.send('POST', `/m/${A.m.id}/api-keys/${k.id}/revoke`);
  assert.equal((await root.send('PATCH', url, { name: 'x' })).statusCode, 404);
});

test('older update events now keep old and new values', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  await root.send('PUT', `/m/${A.m.id}/webhook`, { url: 'https://a.example/hook' });
  await root.send('PUT', `/m/${A.m.id}/webhook`, { url: 'https://b.example/hook' });
  const [w] = await P.audit.list({ action: 'webhook.update', merchantId: A.m.id });
  assert.deepEqual(w.changes.webhook_url, ['https://a.example/hook', 'https://b.example/hook']);

  const second = await P.account(A.m.id, makeKhqr('125101107900099', 'SHOP A TWO'), { label: 'Second' });
  const linked = await P.audit.list({ action: 'account.telegram_linked' });
  assert.ok(linked.some((r) => r.changes?.tg_chat_id?.[1] === second.chatId));
  assert.equal((await owner.send('POST', `/m/${A.m.id}/accounts/${second.id}/unlink`)).statusCode, 200);
  const [un] = await P.audit.list({ action: 'account.telegram_unlinked' });
  assert.deepEqual(un.changes.tg_chat_id, [second.chatId, null]);
});

// ---------- payment corrections ----------

async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await later(25);
  }
}
async function paidOrder(orderRef, amount = '4.00') {
  const created = await P.call(A.key, 'POST', '/v1/payments', { order_ref: orderRef, amount, currency: 'USD' }, { headers: idem() });
  assert.equal(created.statusCode, 201, created.body);
  const { trx } = await P.notify(A.acct.chatId, { amount: created.json().data.pay_amount });
  await P.intents.runOnce();
  return { intent: created.json().data, trx };
}
let linkedTrx;
let webhookSecret;

test('staff with payments.manage link with a reason; others cannot', async (t) => {
  if (!dbOk) return t.skip();
  const created = await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'link-1', amount: '5.00', currency: 'USD' }, { headers: idem() });
  assert.equal(created.statusCode, 201, created.body);
  const { trx } = await P.notify(A.acct.chatId, { amount: '7.77' });
  const url = `/m/${A.m.id}/payments/match`;
  const body = { order_ref: 'link-1', trx_id: trx, force: true, reason: 'customer sent slip' };
  const noReason = await mgrA.s.send('POST', url, { ...body, reason: undefined });
  assert.equal(noReason.statusCode, 400);
  assert.equal(noReason.json().error, 'invalid_request');
  const viewer = await staff(A, 'viewer2@shop-a.test', 'viewer');
  assert.equal((await viewer.s.send('POST', url, body)).statusCode, 403);
  assert.equal((await (await ownerOf(B)).send('POST', url, body)).statusCode, 404);
  const ok = await mgrA.s.send('POST', url, body);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.matched_by, 'manual');
  const [row] = await P.audit.list({ action: 'payment.link' });
  assert.equal(row.reason, 'customer sent slip');
  assert.deepEqual(row.changes.status, ['pending', 'paid'], 'the status before the link');
  linkedTrx = trx;
});

test('unlinking frees the payment, cancels the order and tells the website', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  webhookSecret = (await root.send('POST', `/m/${A.m.id}/webhook/rotate`)).json().secret;
  const { intent, trx } = await paidOrder('unlink-1');
  await until(() => delivered.find((d) => d.body.type === 'payment.paid' && d.body.data.order_ref === 'unlink-1'));
  const res = await mgrA.s.send('POST', `/m/${A.m.id}/transactions/${trx}/unlink`, { reason: 'wrong order' });
  assert.equal(res.statusCode, 200, res.body);
  const [tx] = await P.pool.query(`SELECT intent_id, claimed_ref FROM ${P.tables.tx} WHERE trx_id = ?`, [trx]);
  assert.equal(tx.intent_id, null);
  assert.equal(tx.claimed_ref, null);
  const [it] = await P.pool.query(`SELECT status, trx_id FROM ${P.tables.intents} WHERE public_id = ?`, [intent.id]);
  assert.equal(it.status, 'cancelled');
  assert.equal(it.trx_id, null);
  const event = await until(() => delivered.find((d) => d.body.type === 'payment.unlinked' && d.body.data.order_ref === 'unlink-1'));
  assert.equal(event.body.data.status, 'cancelled');
  assert.equal(event.headers['x-webhook-signature'],
    signWebhook(webhookSecret, event.headers['x-webhook-timestamp'], JSON.stringify(event.body)));
  const again = await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'unlink-1', amount: '4.00', currency: 'USD' }, { headers: idem() });
  assert.equal(again.statusCode, 201, again.body);
  assert.equal(again.json().data.status, 'pending');
  const [row] = await P.audit.list({ action: 'payment.unlink' });
  assert.equal(row.reason, 'wrong order');
  assert.deepEqual(row.changes.status, ['paid', 'cancelled']);
});

test('an unlink during an in-flight paid webhook is still delivered', async (t) => {
  if (!dbOk) return t.skip();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let inflight = false;
  const types = [];
  const original = webhookStub;
  webhookStub = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.data?.order_ref === 'race-1') {
      if (body.type === 'payment.paid') {
        inflight = true;
        await gate;
      }
      types.push(body.type);
    }
    return original(url, init);
  };
  try {
    const { intent, trx } = await paidOrder('race-1');
    await until(() => inflight);
    assert.equal((await mgrA.s.send('POST', `/m/${A.m.id}/transactions/${trx}/unlink`, { reason: 'wrong order' })).statusCode, 200);
    release();
    await until(() => types.includes('payment.unlinked'));
    assert.deepEqual(types, ['payment.paid', 'payment.unlinked']);
    const row = await until(async () => {
      const [r] = await P.pool.query(`SELECT webhook_status, webhook_event FROM ${P.tables.intents} WHERE public_id = ?`, [intent.id]);
      return r.webhook_status === 'sent' ? r : null;
    });
    assert.equal(row.webhook_event, 'payment.unlinked');
  } finally {
    release();
    webhookStub = original;
  }
});

test('reviewing a flagged payment takes it off the review list', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const flaggedBefore = (await P.reports.summary(A.m.id)).flagged_today;
  const { trx } = await P.notify(A.acct.chatId, { amount: '6.66', shop: 'OTHER NAME' });
  const list = async (status) => (await owner.get(`/m/${A.m.id}/transactions?status=${status}&page_size=100`)).json().data;
  assert.ok((await list('flagged')).some((x) => x.trx_id === trx));
  assert.equal((await P.reports.summary(A.m.id)).flagged_today, flaggedBefore + 1);
  const url = `/m/${A.m.id}/transactions/${trx}/review`;
  const ok = await mgrA.s.send('POST', url, { reason: 'checked with the shop' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(!(await list('flagged')).some((x) => x.trx_id === trx));
  const reviewed = (await list('reviewed')).find((x) => x.trx_id === trx);
  assert.equal(reviewed.review_note, 'checked with the shop');
  assert.equal((await P.reports.summary(A.m.id)).flagged_today, flaggedBefore);
  assert.equal((await mgrA.s.send('POST', url, { reason: 'again please' })).json().error, 'already_reviewed');
  const plain = await mgrA.s.send('POST', `/m/${A.m.id}/transactions/${linkedTrx}/review`, { reason: 'not flagged' });
  assert.equal(plain.json().error, 'not_flagged');
});

test('only the superadmin moves a payment, never a linked one', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const { trx } = await P.notify('-100999000111', { amount: '8.88' });
  const body = { merchant_id: A.m.id, account_id: A.acct.id, reason: 'belongs to shop A' };
  assert.equal((await owner.send('POST', `/transactions/${trx}/move`, body)).statusCode, 403);
  const moved = await root.send('POST', `/transactions/${trx}/move`, body);
  assert.equal(moved.statusCode, 200, moved.body);
  const txs = (await owner.get(`/m/${A.m.id}/transactions?page_size=100`)).json().data;
  assert.ok(txs.some((x) => x.trx_id === trx));
  const [row] = await P.audit.list({ action: 'transaction.moved' });
  assert.deepEqual(row.changes.merchant_id, [null, A.m.id]);
  const linked = await root.send('POST', `/transactions/${linkedTrx}/move`, body);
  assert.equal(linked.json().error, 'linked');
  const { trx: other } = await P.notify('-100999000112', { amount: '8.89' });
  const wrongAccount = await root.send('POST', `/transactions/${other}/move`, { ...body, account_id: B.acct.id });
  assert.equal(wrongAccount.statusCode, 404);
  assert.equal(wrongAccount.json().error, 'account_not_found');
});

test('console cancel needs a reason', async (t) => {
  if (!dbOk) return t.skip();
  const c = await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'cancel-1', amount: '9.00', currency: 'USD' }, { headers: idem() });
  const url = `/m/${A.m.id}/payments/${c.json().data.id}/cancel`;
  assert.equal((await mgrA.s.send('POST', url, {})).statusCode, 400);
  const ok = await mgrA.s.send('POST', url, { reason: 'customer changed mind' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.status, 'cancelled');
  const [row] = await P.audit.list({ action: 'payment.cancel' });
  assert.equal(row.reason, 'customer changed mind');
});

test('webhook attempts appear in the request log', async (t) => {
  if (!dbOk) return t.skip();
  await P.requestLog.flush();
  const rows = await P.requestLog.list({ kinds: ['webhook_out'], merchantId: A.m.id });
  assert.ok(rows.some((r) => r.summary?.startsWith('payment.paid')), JSON.stringify(rows.slice(0, 3)));
});

// ---------- fixes from the final review ----------

test('emails that are not well-formed text are refused', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const res = await owner.send('POST', '/me/email', { email: 'me\ud800@x.co', password: 'Owner-password-123' });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().error, 'invalid_request');
});

test('webhook ids stay unique when an order is unlinked and paid again', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await paidOrder('again-1');
  const mine = () => delivered.filter((d) => d.body.data?.order_ref === 'again-1');
  await until(() => mine().some((d) => d.body.type === 'payment.paid'));
  assert.equal((await mgrA.s.send('POST', `/m/${A.m.id}/transactions/${trx}/unlink`, { reason: 'wrong order' })).statusCode, 200);
  await until(() => mine().some((d) => d.body.type === 'payment.unlinked'));
  const relink = await mgrA.s.send('POST', `/m/${A.m.id}/payments/match`, { order_ref: 'again-1', trx_id: trx, force: true, reason: 'right payment after all' });
  assert.equal(relink.statusCode, 200, relink.body);
  await until(() => mine().length >= 3);
  const ids = mine().map((d) => d.headers['x-webhook-id']);
  assert.deepEqual(mine().map((d) => d.body.type), ['payment.paid', 'payment.unlinked', 'payment.paid']);
  assert.equal(new Set(ids).size, ids.length, ids.join(' '));
  assert.ok(mine().every((d) => d.body.id === d.headers['x-webhook-id']));
});

test('a QR with the same shop id but another Bakong account is refused', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const body = `${SHOP_QR_USD.slice(0, SHOP_QR_USD.lastIndexOf('6304')).replace('abaakhppxxx@abaa', 'abaakhppyyy@abaa')}6304`;
  const res = await owner.send('PATCH', `/m/${A.m.id}/accounts/${A.acct.id}`, { khqr: body + crc16(body) });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().error, 'different_account');
});

test('moving a payment out of a shop is logged for that shop too', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await P.notify(A.acct.chatId, { amount: '6.10' });
  await P.intents.runOnce();
  const res = await root.send('POST', `/transactions/${trx}/move`, { merchant_id: B.m.id, account_id: B.acct.id, reason: 'paid to the wrong shop' });
  assert.equal(res.statusCode, 200, res.body);
  const rows = await P.audit.list({ action: 'transaction.moved', merchantId: A.m.id });
  assert.ok(rows.some((r) => r.target === trx), JSON.stringify(rows));
});

// ---------- API credentials are issued by the superadmin only ----------

test('only the superadmin creates API keys, sets webhooks and makes secrets', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  assert.equal((await owner.send('POST', `/m/${A.m.id}/api-keys`, { name: 'shop key' })).statusCode, 403);
  const made = await root.send('POST', `/m/${A.m.id}/api-keys`, { name: 'by root' });
  assert.equal(made.statusCode, 201, made.body);
  assert.match(made.json().secret, /^sk_/);
  const keyId = made.json().data.id;
  assert.equal((await owner.send('PATCH', `/m/${A.m.id}/api-keys/${keyId}`, { name: 'renamed' })).statusCode, 403);
  assert.equal((await owner.send('PUT', `/m/${A.m.id}/webhook`, { url: 'https://c.example/hook' })).statusCode, 403);
  assert.equal((await owner.send('POST', `/m/${A.m.id}/webhook/rotate`)).statusCode, 403);
  // what the shop keeps: seeing its keys and webhook, testing the webhook, revoking a key at once
  assert.equal((await owner.get(`/m/${A.m.id}/api-keys`)).statusCode, 200);
  assert.equal((await owner.get(`/m/${A.m.id}/webhook`)).statusCode, 200);
  assert.equal((await owner.send('POST', `/m/${A.m.id}/webhook/test`)).statusCode, 200);
  assert.equal((await owner.send('POST', `/m/${A.m.id}/api-keys/${keyId}/revoke`)).statusCode, 200);
  const [revoked] = await P.audit.list({ action: 'api_key.revoke' });
  assert.deepEqual(revoked.changes, { status: ['active', 'revoked'] });
});

test('turning 2FA on and off is logged with old and new values', async (t) => {
  if (!dbOk) return t.skip();
  const u = await staff(A, 'totp-onoff@shop-a.test', 'viewer');
  const secret = (await u.s.send('POST', '/me/totp/setup')).json().secret;
  const step = Math.floor(Date.now() / 30_000);
  assert.equal((await u.s.send('POST', '/me/totp/enable', { code: totpAt(secret, step) })).statusCode, 200);
  const off = await u.s.send('POST', '/me/totp/disable', { password: 'Staff-password-123', code: totpAt(secret, step + 1) });
  assert.equal(off.statusCode, 200, off.body);
  const mine = async (action) => (await P.audit.list({ action })).find((r) => r.actor_id === u.id);
  assert.deepEqual((await mine('user.2fa_enabled')).changes, { totp_enabled: [false, true] });
  assert.deepEqual((await mine('user.2fa_disabled')).changes, { totp_enabled: [true, false] });
});

test('an email longer than the column is refused, not a server error', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await ownerOf(A);
  const long = `${'a'.repeat(64)}@${'b'.repeat(130)}.test`; // a valid shape, 200 characters
  const r = await owner.send('POST', `/m/${A.m.id}/users`, { email: long, name: 'Long', role: 'viewer' });
  assert.equal(r.statusCode, 400, r.body);
  const me = await owner.send('POST', '/me/email', { email: long, password: 'Owner-password-123' });
  assert.equal(me.statusCode, 400, me.body);
});
