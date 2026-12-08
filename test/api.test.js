// HTTP surface: merchant API (signatures, idempotency, isolation), console (sessions, 2FA, CSRF, roles),
// payment page and security headers. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr, later } = await import('./helpers/platform.js');
const { apiSignature, totpAt } = await import('../src/security.js');

let P;
let dbOk = true;
let A; // { m, acct, key }
let B;
let rootSession;
let rootSecret;

before(async () => {
  try {
    P = await startPlatform(`zzta_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'shop-a');
  const mb = await P.merchant('Shop B', 'shop-b');
  A = { m: ma, acct: await P.account(ma.id, SHOP_QR_USD), key: await P.key(ma.id) };
  B = { m: mb, acct: await P.account(mb.id, makeKhqr('125101107900011', 'SHOP B')), key: await P.key(mb.id) };
});

after(async () => {
  if (dbOk) await P.close();
});

const idem = () => ({ 'idempotency-key': `idem-${Math.random().toString(36).slice(2)}-${Date.now()}` });

// ---------- merchant API ----------

test('merchant API: every request must be signed, fresh, single-use, from an allowed IP', async (t) => {
  if (!dbOk) return t.skip();
  const ok = await P.call(A.key, 'GET', '/v1/ping');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().merchant.code, A.m.code);
  assert.equal(ok.headers['cache-control'], 'no-store');

  const bare = await P.app.inject({ method: 'GET', url: '/v1/ping' });
  assert.equal(bare.json().error, 'missing_signature');
  const wrongSecret = await P.call({ ...A.key, secret: 'sk_wrong' }, 'GET', '/v1/ping');
  assert.equal(wrongSecret.json().error, 'bad_signature');
  const stale = await P.call(A.key, 'GET', '/v1/ping', undefined, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal(stale.json().error, 'stale_timestamp');
  const unknown = await P.call({ keyId: 'mk_nope', secret: 'x' }, 'GET', '/v1/ping');
  assert.equal(unknown.json().error, 'invalid_key');

  // the exact same signed request cannot be sent twice; identical requests with their own nonces are fine
  const ts = Math.floor(Date.now() / 1000);
  const nonce = 'replay-test-nonce-0001';
  const headers = { 'x-api-key': A.key.keyId, 'x-timestamp': String(ts), 'x-nonce': nonce, 'x-signature': apiSignature(A.key.secret, { timestamp: ts, nonce, method: 'GET', path: '/v1/accounts', body: '' }) };
  assert.equal((await P.app.inject({ method: 'GET', url: '/v1/accounts', headers })).statusCode, 200);
  assert.equal((await P.app.inject({ method: 'GET', url: '/v1/accounts', headers })).json().error, 'replayed');
  const same = await Promise.all([1, 2, 3].map(() => P.call(A.key, 'GET', '/v1/accounts', undefined, { timestamp: ts })));
  assert.deepEqual(same.map((r) => r.statusCode), [200, 200, 200]);
  assert.equal((await P.call(A.key, 'GET', '/v1/ping', undefined, { nonce: 'short' })).json().error, 'bad_nonce');
  // the signature covers the query string and the nonce
  const tampered = await P.app.inject({ method: 'GET', url: '/v1/accounts?x=1', headers: { ...headers, 'x-nonce': 'replay-test-nonce-0002' } });
  assert.equal(tampered.json().error, 'bad_signature');

  // IP allowlist; X-Forwarded-For is only believed from a trusted proxy (here: loopback / private / Cloudflare)
  const locked = await P.key(A.m.id, { ip_allowlist: ['198.51.100.7'] });
  assert.equal((await P.call(locked, 'GET', '/v1/ping', undefined, { remoteAddress: '198.51.100.7' })).statusCode, 200);
  const spoof = await P.call(locked, 'GET', '/v1/ping', undefined, { remoteAddress: '203.0.113.9', headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(spoof.json().error, 'ip_not_allowed');
  const viaProxy = await P.call(locked, 'GET', '/v1/ping', undefined, { remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(viaProxy.statusCode, 200);

  // revoked keys stop working at once
  const temp = await P.key(A.m.id);
  await P.apiKeys.revoke(A.m.id, temp.id, await P.ensureSuperadmin());
  assert.equal((await P.call(temp, 'GET', '/v1/ping')).json().error, 'invalid_key');
});

test('merchant API: create is idempotent; strict input; one merchant never sees another', async (t) => {
  if (!dbOk) return t.skip();
  const body = { order_ref: 'WEB-1', amount: '12.50', currency: 'USD', customer_ref: 'c-1', metadata: { cart: 3 } };
  assert.equal((await P.call(A.key, 'POST', '/v1/payments', body)).json().error, 'idempotency_key_required');
  const key = idem();
  const first = await P.call(A.key, 'POST', '/v1/payments', body, { headers: key });
  assert.equal(first.statusCode, 201);
  const p = first.json().data;
  assert.equal(p.pay_amount, '12.49');
  assert.equal(p.status, 'pending');
  assert.ok(p.qr_string.startsWith('000201010212'));
  for (const hidden of ['merchant_id', 'webhook_status', 'matched_by']) assert.equal(Object.hasOwn(p, hidden), false, hidden);

  const replay = await P.call(A.key, 'POST', '/v1/payments', body, { headers: key });
  assert.equal(replay.statusCode, 201);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.equal(replay.json().data.id, p.id);
  const reused = await P.call(A.key, 'POST', '/v1/payments', { ...body, amount: '99.00' }, { headers: key });
  assert.equal(reused.statusCode, 422);
  const sneaky = await P.call(A.key, 'POST', '/v1/payments', { ...body, merchant_id: B.m.id }, { headers: idem() });
  assert.equal(sneaky.statusCode, 400);

  // B: same order ref is its own order; A's payment is invisible to B
  const b = await P.call(B.key, 'POST', '/v1/payments', body, { headers: idem() });
  assert.equal(b.statusCode, 201);
  assert.notEqual(b.json().data.id, p.id);
  assert.equal((await P.call(B.key, 'GET', `/v1/payments/${p.id}`)).statusCode, 404);
  assert.equal((await P.call(B.key, 'GET', `/v1/payments?order_ref=WEB-1`)).json().data.id, b.json().data.id);
  assert.equal((await P.call(B.key, 'POST', `/v1/payments/${p.id}/cancel`)).statusCode, 404);
  const accounts = (await P.call(B.key, 'GET', '/v1/accounts')).json().data;
  assert.deepEqual(accounts.map((a) => a.id), [B.acct.id]);
  const foreignAccount = await P.call(B.key, 'POST', '/v1/payments', { order_ref: 'X-2', amount: '1.00', account_id: A.acct.id }, { headers: idem() });
  assert.equal(foreignAccount.json().error, 'account_not_found');
});

test('merchant API: long-poll answers the moment the order is paid; paid orders cannot be cancelled', async (t) => {
  if (!dbOk) return t.skip();
  const created = (await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'WEB-LP', amount: '3.00' }, { headers: idem() })).json().data;
  const started = Date.now();
  const waiting = P.call(A.key, 'GET', `/v1/payments/${created.id}?wait=20`);
  await later(300);
  await P.notify(A.acct.chatId, { amount: created.pay_amount });
  await P.intents.runOnce();
  const res = await waiting;
  assert.equal(res.json().data.status, 'paid');
  assert.ok(Date.now() - started < 10_000);
  const cancel = await P.call(A.key, 'POST', `/v1/payments/${created.id}/cancel`);
  assert.equal(cancel.json().error, 'already_paid');

  const other = (await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'WEB-CX', amount: '3.00' }, { headers: idem() })).json().data;
  assert.equal((await P.call(A.key, 'POST', `/v1/payments/${other.id}/cancel`)).json().data.status, 'cancelled');
});

test('merchant API: cancelling never waits for a slow change log', async (t) => {
  if (!dbOk) return t.skip();
  const p = (await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'WEB-SLOWLOG', amount: '3.30' }, { headers: idem() })).json().data;
  const record = P.audit.record;
  let late;
  P.audit.record = (...args) => (late = new Promise((r) => setTimeout(r, 3000)).then(() => record.apply(P.audit, args)));
  let took;
  try {
    const started = Date.now();
    const res = await P.call(A.key, 'POST', `/v1/payments/${p.id}/cancel`);
    took = Date.now() - started;
    assert.equal(res.statusCode, 200, res.body);
  } finally {
    P.audit.record = record;
  }
  assert.ok(took < 2000, `answered after ${took} ms`);
  await late;
  const [row] = await P.audit.list({ action: 'payment.cancel' });
  assert.equal(row.target, 'WEB-SLOWLOG', 'the change log row still lands');
});

test('merchant API: without account_id a payment goes to the oldest ready account; account_id picks another', async (t) => {
  if (!dbOk) return t.skip();
  const actor = await P.ensureSuperadmin();
  const second = await P.merchants.createAccount(B.m.id, { label: 'Second', khqr: makeKhqr('125101107900012', 'SHOP B') }, actor);
  const notReady = await P.call(B.key, 'POST', '/v1/payments', { order_ref: 'NR-1', amount: '1.00', account_id: second.id }, { headers: idem() });
  assert.equal(notReady.json().error, 'account_not_ready');
  const { code } = await P.merchants.createPairingCode(second.id, B.m.id, actor);
  await P.merchants.pairChat(code, { chatId: '-1007770001234', title: 'B2' });
  await P.merchants.markAbaConnected('-1007770001234');
  const oldest = await P.call(B.key, 'POST', '/v1/payments', { order_ref: 'AMB-1', amount: '1.00' }, { headers: idem() });
  assert.equal(oldest.statusCode, 201, oldest.body);
  assert.deepEqual([oldest.json().data.account_id, oldest.json().data.bank], [B.acct.id, 'ABA']);
  const chosen = await P.call(B.key, 'POST', '/v1/payments', { order_ref: 'AMB-2', amount: '1.00', account_id: second.id }, { headers: idem() });
  assert.equal(chosen.json().data.account_id, second.id);
  await P.merchants.updateAccount(B.acct.id, B.m.id, { status: 'disabled' }, actor);
  try {
    const next = await P.call(B.key, 'POST', '/v1/payments', { order_ref: 'AMB-3', amount: '1.00' }, { headers: idem() });
    assert.equal(next.json().data.account_id, second.id); // the oldest is disabled: the next ready one
  } finally {
    await P.merchants.updateAccount(B.acct.id, B.m.id, { status: 'active' }, actor);
  }
  const accounts = (await P.call(B.key, 'GET', '/v1/accounts')).json().data;
  assert.deepEqual(accounts.map((a) => [a.id, a.bank]), [[B.acct.id, 'ABA'], [second.id, 'ABA']]);
});

test('suspended merchant: API keys and staff logins stop working', async (t) => {
  if (!dbOk) return t.skip();
  const actor = await P.ensureSuperadmin();
  const m = await P.merchant('Shop S', 'shop-s');
  const key = await P.key(m.id);
  await P.merchants.update(m.id, { status: 'suspended' }, actor);
  assert.equal((await P.call(key, 'GET', '/v1/ping')).json().error, 'merchant_suspended');
  const login = await P.app.inject({ method: 'POST', url: '/admin/api/login', remoteAddress: '192.0.2.50', payload: { email: m.ownerUser.email, password: m.ownerTemp } });
  assert.equal(login.json().error, 'merchant_suspended');
});

// ---------- console ----------

test('console: superadmin must set up 2FA, then every sign-in needs a fresh code', async (t) => {
  if (!dbOk) return t.skip();
  const root = await P.ensureSuperadmin();
  const s = await P.session(root.email, 'Root-password-123');
  const blocked = await s.get('/global/summary');
  assert.equal(blocked.json().error, 'mfa_setup_required');
  assert.equal((await s.get('/me')).statusCode, 200, '/me stays reachable to finish the setup');
  const setup = await s.send('POST', '/me/totp/setup');
  rootSecret = setup.json().secret;
  assert.match(setup.json().uri, /issuer=ZEROGATEPAYKH/, 'authenticator apps show the platform\'s name');
  const qr = await s.get('/me/totp/qr.png');
  assert.equal(qr.headers['content-type'], 'image/png');
  const step = Math.floor(Date.now() / 30_000);
  assert.equal((await s.send('POST', '/me/totp/enable', { code: '000000' })).json().error, 'invalid_code');
  assert.equal((await s.send('POST', '/me/totp/enable', { code: totpAt(rootSecret, step) })).statusCode, 200);
  assert.equal((await s.get('/global/summary')).statusCode, 200);

  // new sign-in: password alone is not enough; a used code is refused
  const login = await P.app.inject({ method: 'POST', url: '/admin/api/login', payload: { email: root.email, password: 'Root-password-123' } });
  assert.equal(login.json().mfa_required, true);
  const cookie = login.headers['set-cookie'].split(';')[0];
  assert.equal((await P.app.inject({ method: 'GET', url: '/admin/api/global/summary', headers: { cookie } })).json().error, 'mfa_required');
  const reused = await P.app.inject({ method: 'POST', url: '/admin/api/login/totp', headers: { cookie }, payload: { code: totpAt(rootSecret, step) } });
  assert.equal(reused.json().error, 'invalid_code');
  const fresh = await P.app.inject({ method: 'POST', url: '/admin/api/login/totp', headers: { cookie }, payload: { code: totpAt(rootSecret, step + 1) } });
  assert.equal(fresh.statusCode, 200);
  rootSession = { ...s, cookie };
  const me = await P.app.inject({ method: 'GET', url: '/admin/api/me', headers: { cookie } });
  rootSession.csrf = me.json().csrf;
  rootSession.get = (url) => P.app.inject({ method: 'GET', url: `/admin/api${url}`, headers: { cookie } });
  rootSession.send = (method, url, payload = {}) => P.app.inject({ method, url: `/admin/api${url}`, payload, headers: { cookie, 'x-csrf-token': rootSession.csrf } });
  assert.ok(login.headers['set-cookie'].includes('HttpOnly') && login.headers['set-cookie'].includes('SameSite=Strict'));
});

test('console: wrong passwords lock the account; CSRF token, Origin and JSON are required for changes', async (t) => {
  if (!dbOk) return t.skip();
  const m = await P.merchant('Shop L', 'shop-l');
  const tryLogin = (password) => P.app.inject({ method: 'POST', url: '/admin/api/login', remoteAddress: '192.0.2.10', payload: { email: m.ownerUser.email, password } });
  for (let n = 0; n < 5; n++) assert.equal((await tryLogin('wrong-password-1')).json().error, 'invalid_credentials');
  assert.equal((await tryLogin(m.ownerTemp)).json().error, 'locked', 'even the right password is refused while locked');
  assert.equal((await P.app.inject({ method: 'POST', url: '/admin/api/login', remoteAddress: '192.0.2.10', payload: { email: 'nobody@x.test', password: 'x' } })).json().error, 'invalid_credentials');

  const s = await P.session(A.m.ownerUser.email, A.m.ownerTemp, { newPassword: 'Owner-pass-12345', remoteAddress: '192.0.2.11' });
  const noCsrf = await P.app.inject({ method: 'POST', url: `/admin/api/m/${A.m.id}/api-keys`, headers: { cookie: s.cookie }, payload: { name: 'x' } });
  assert.equal(noCsrf.json().error, 'csrf');
  const evil = await s.send('POST', `/m/${A.m.id}/api-keys`, { name: 'x' }, { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.json().error, 'bad_origin');
  const form = await P.app.inject({ method: 'POST', url: `/admin/api/m/${A.m.id}/api-keys`, headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'content-type': 'text/plain' }, payload: '{"name":"x"}' });
  assert.equal(form.statusCode, 415);
  const good = await s.send('POST', `/m/${A.m.id}/api-keys`, { name: 'from console' }, { headers: { origin: 'http://pay.test' } });
  assert.equal(good.json().error, 'forbidden', 'past CSRF/Origin/JSON checks; API keys are issued by the superadmin only');
  const byRoot = await rootSession.send('POST', `/m/${A.m.id}/api-keys`, { name: 'from console' });
  assert.equal(byRoot.statusCode, 201);
  assert.match(byRoot.json().secret, /^sk_/);
});

test('console: a temporary password must be changed before anything else', async (t) => {
  if (!dbOk) return t.skip();
  const s = await P.session(B.m.ownerUser.email, B.m.ownerTemp, { remoteAddress: '192.0.2.12' });
  assert.equal((await s.get(`/m/${B.m.id}/summary`)).json().error, 'password_change_required');
  assert.equal((await s.send('POST', '/me/password', { current: B.m.ownerTemp, next: 'short' })).statusCode, 400);
  assert.equal((await s.send('POST', '/me/password', { current: B.m.ownerTemp, next: 'Owner-B-pass-2026' })).statusCode, 200);
  assert.equal((await s.get(`/m/${B.m.id}/summary`)).statusCode, 200);
});

test('console roles: staff see only their merchant and only what their role allows', async (t) => {
  if (!dbOk) return t.skip();
  const owner = await P.session(A.m.ownerUser.email, 'Owner-pass-12345', { remoteAddress: '192.0.2.13' });
  // the owner cannot reach another merchant or the platform pages
  assert.equal((await owner.get(`/m/${B.m.id}/transactions`)).statusCode, 404);
  assert.equal((await owner.get('/global/summary')).json().error, 'forbidden');
  assert.equal((await owner.get('/merchants')).json().error, 'forbidden');
  // linking by hand needs a written reason; moving a payment between shops is platform-only
  assert.equal((await owner.send('POST', `/m/${A.m.id}/payments/match`, { order_ref: 'x', trx_id: 'y' })).json().error, 'invalid_request');
  assert.equal((await owner.send('POST', '/transactions/TX0001/move', { merchant_id: A.m.id, account_id: 1, reason: 'mine' })).json().error, 'forbidden');

  const viewer = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'viewer@shop-a.test', name: 'Viewer', role: 'viewer' });
  assert.equal(viewer.statusCode, 201);
  const helper = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'helper@shop-a.test', name: 'Helper', role: 'custom', permissions: ['overview.view', 'users.view', 'users.manage'] });
  assert.equal(helper.statusCode, 201);
  assert.equal((await owner.send('POST', `/m/${A.m.id}/users`, { email: 'viewer@shop-a.test', name: 'Dup', role: 'viewer' })).json().error, 'email_taken');

  const v = await P.session('viewer@shop-a.test', viewer.json().temporary_password, { newPassword: 'Viewer-pass-123', remoteAddress: '192.0.2.14' });
  assert.equal((await v.get(`/m/${A.m.id}/transactions`)).statusCode, 200);
  assert.equal((await v.get(`/m/${A.m.id}/api-keys`)).json().error, 'forbidden');
  assert.equal((await v.send('POST', `/m/${A.m.id}/accounts/${A.acct.id}/pairing-code`)).json().error, 'forbidden');
  assert.equal((await v.get(`/m/${A.m.id}/transactions.csv`)).json().error, 'forbidden');

  // a user can only hand out permissions they hold themselves
  const hp = await P.session('helper@shop-a.test', helper.json().temporary_password, { newPassword: 'Helper-pass-123', remoteAddress: '192.0.2.15' });
  assert.equal((await hp.send('POST', `/m/${A.m.id}/users`, { email: 'boss@shop-a.test', name: 'Boss', role: 'manager' })).json().error, 'cannot_assign');
  assert.equal((await hp.send('POST', `/m/${A.m.id}/users`, { email: 'boss@shop-a.test', name: 'Boss', role: 'owner' })).json().error, 'cannot_assign');

  // nobody changes their own role; the last owner cannot be removed
  assert.equal((await owner.send('PATCH', `/m/${A.m.id}/users/${owner.user.id}`, { role: 'viewer' })).json().error, 'self_change');
  const rootDemote = await rootSession.send('PATCH', `/m/${A.m.id}/users/${owner.user.id}`, { role: 'manager' });
  assert.equal(rootDemote.json().error, 'last_owner');

  // disabling a user signs them out immediately
  await owner.send('PATCH', `/m/${A.m.id}/users/${viewer.json().data.id}`, { status: 'disabled' });
  assert.equal((await v.get(`/m/${A.m.id}/transactions`)).json().error, 'unauthorized');
});

test('console reports: per merchant and across all merchants; CSV is formula-safe', async (t) => {
  if (!dbOk) return t.skip();
  await P.pipeline.submit({
    text: '$2.00 paid by =HYPERLINK("http://x") (*1) on Dec 01, 09:00 AM via ABA PAY at BOU BIBI. Trx. ID: 99887766554, APV: 1.',
    receivedAt: new Date(), source: 'telegram_bot', tgChatId: A.acct.chatId, tgMessageId: 5, merchantId: A.m.id, accountId: A.acct.id, expectedName: 'BOU BIBI',
  });
  const all = (await rootSession.get('/global/report')).json();
  const usdA = all.rows.find((r) => r.merchant_id === A.m.id && r.currency === 'USD');
  const usdB = all.rows.find((r) => r.merchant_id === B.m.id && r.currency === 'USD');
  const summary = (await rootSession.get('/global/summary')).json().data;
  const usd = summary.money.find((x) => x.currency === 'USD');
  assert.equal(Number(usd.month.total).toFixed(2), (Number(usdA.total) + Number(usdB?.total ?? 0)).toFixed(2));
  const csv = await rootSession.get(`/m/${A.m.id}/transactions.csv`);
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8');
  assert.ok(csv.body.startsWith('﻿'));
  assert.ok(csv.body.includes(`"'=HYPERLINK(""http://x"")"`), csv.body.split('\r\n').find((l) => l.includes('HYPERLINK')));
  const daily = (await rootSession.get(`/m/${B.m.id}/daily`)).json();
  assert.ok(daily.rows.every((r) => r.merchant_id === B.m.id));
  assert.equal((await rootSession.get('/global/report?from=2026-01-01&to=2028-01-01')).json().error, 'invalid_request');
  const audit = (await rootSession.get('/logs/changes')).json().data;
  assert.ok(audit.some((a) => a.action === 'transactions.export'));
});

test('console accounts: add an ABA account from a QR image', async (t) => {
  if (!dbOk) return t.skip();
  const { default: QRCode } = await import('qrcode');
  const png = await QRCode.toBuffer(makeKhqr('125101107900013', 'SHOP A TWO'), { width: 300 });
  const res = await rootSession.send('POST', `/m/${A.m.id}/accounts`, { label: 'From image', qr_image: `data:image/png;base64,${png.toString('base64')}` });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().data.khqr_name, 'SHOP A TWO');
  assert.equal(res.json().data.status, 'setup');
  const bad = await rootSession.send('POST', `/m/${A.m.id}/accounts`, { label: 'Broken', qr_image: Buffer.from('not an image').toString('base64') });
  assert.equal(bad.statusCode, 400);
  const pair = await rootSession.send('POST', `/m/${A.m.id}/accounts/${res.json().data.id}/pairing-code`);
  assert.match(pair.json().code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(pair.json().bot_username, 'test_bot');
});

test('console: where a payment can go lists each account with its bank', async (t) => {
  if (!dbOk) return t.skip();
  const res = await rootSession.get(`/merchants/${A.m.id}/accounts`);
  assert.equal(res.statusCode, 200);
  assert.ok(res.json().data.length > 0);
  for (const a of res.json().data) assert.equal(a.bank, 'ABA');
});

// ---------- public pages + headers ----------

test('payment page, QR image and status: public by unguessable id, nothing internal exposed', async (t) => {
  if (!dbOk) return t.skip();
  const p = (await P.call(A.key, 'POST', '/v1/payments', { order_ref: 'PAGE-1', amount: '4.00' }, { headers: idem() })).json().data;
  const page = await P.app.inject({ method: 'GET', url: `/pay/${p.id}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'nonce-/);
  assert.ok(page.body.includes('BOU BIBI'));
  const img = await P.app.inject({ method: 'GET', url: `/pay/${p.id}/qr.png` });
  assert.equal(img.headers['content-type'], 'image/png');
  const status = (await P.app.inject({ method: 'GET', url: `/pay/${p.id}/status` })).json().data;
  assert.deepEqual(Object.keys(status).sort(), ['amount', 'can_renew', 'currency', 'expires_at', 'merchant', 'order_ref', 'paid_at', 'pay_amount', 'return_url', 'status']);
  assert.equal((await P.app.inject({ method: 'GET', url: '/pay/AAAAAAAAAAAAAAAAAAAAAA' })).statusCode, 404);
});

test('console page and API carry strict security headers; health says only up/down', async (t) => {
  if (!dbOk) return t.skip();
  const page = await P.app.inject({ method: 'GET', url: '/admin' });
  assert.equal(page.statusCode, 200);
  const csp = page.headers['content-security-policy'];
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  const asset = page.body.match(/\/admin\/assets\/app\.js\?v=([0-9a-f]+)/);
  assert.ok(asset);
  const js = await P.app.inject({ method: 'GET', url: asset[0] });
  assert.match(js.headers['cache-control'], /immutable/);
  assert.equal((await P.app.inject({ method: 'GET', url: '/admin/assets/..%2Fconsole-api.js' })).statusCode, 400);
  const health = await P.app.inject({ method: 'GET', url: '/health' });
  assert.deepEqual(health.json(), { ok: true });
  assert.equal((await P.app.inject({ method: 'GET', url: '/' })).headers.location, '/admin');
  assert.equal((await P.app.inject({ method: 'GET', url: '/admin/api/me' })).json().error, 'unauthorized');
});

test('the published example client works against a real server (signing, retries, webhook check)', async (t) => {
  if (!dbOk) return t.skip();
  const { AbaPayClient, AbaPayError } = await import('../examples/node-client.mjs');
  const { signWebhook } = await import('../src/webhook.js');
  await P.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = P.app.server.address();
  const aba = new AbaPayClient({ baseUrl: `http://127.0.0.1:${port}`, keyId: A.key.keyId, secret: A.key.secret });
  assert.equal((await aba.ping()).merchant.code, A.m.code);
  const { data } = await aba.createPayment({ orderRef: 'CLIENT-1/A', amount: '5.00', metadata: { source: 'test' } });
  const again = await aba.createPayment({ orderRef: 'CLIENT-1/A', amount: '5.00' });
  assert.equal(again.data.id, data.id, 'same order, same amount -> same request');
  assert.equal((await aba.findByOrder('CLIENT-1/A')).data.id, data.id);
  assert.equal((await aba.getPayment(data.id)).data.status, 'pending');
  assert.equal((await aba.cancelPayment(data.id)).data.status, 'cancelled');
  const auto = (await aba.createPayment({ amount: '1.10' })).data;
  assert.match(auto.order_ref, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal((await aba.findByOrder(auto.order_ref)).data.id, auto.id);
  await assert.rejects(aba.getPayment('A'.repeat(22)), (err) => err instanceof AbaPayError && err.status === 404);
  const wrong = new AbaPayClient({ baseUrl: `http://127.0.0.1:${port}`, keyId: A.key.keyId, secret: 'sk_wrong' });
  await assert.rejects(wrong.ping(), (err) => err.code === 'bad_signature');

  const body = JSON.stringify({ id: 'evt_1_paid', type: 'payment.paid', data: { order_ref: 'X' } });
  const ts = Math.floor(Date.now() / 1000);
  const event = AbaPayClient.verifyWebhook({ secret: 'whsec_test', rawBody: body, timestamp: ts, signature: signWebhook('whsec_test', ts, body) });
  assert.equal(event.type, 'payment.paid');
  assert.throws(() => AbaPayClient.verifyWebhook({ secret: 'whsec_test', rawBody: `${body} `, timestamp: ts, signature: signWebhook('whsec_test', ts, body) }), /bad webhook signature/);
  assert.throws(() => AbaPayClient.verifyWebhook({ secret: 'whsec_test', rawBody: body, timestamp: ts - 3600, signature: signWebhook('whsec_test', ts - 3600, body) }), /too old/);
});

test('example clients can be downloaded from the console', async (t) => {
  if (!dbOk) return t.skip();
  const node = await P.app.inject({ method: 'GET', url: '/admin/examples/node-client.mjs' });
  assert.equal(node.statusCode, 200);
  assert.match(node.headers['content-disposition'], /^attachment; filename="node-client\.mjs"$/);
  assert.match(node.headers['content-type'], /^text\/plain/);
  assert.ok(node.body.includes('class AbaPayClient'));
  const php = await P.app.inject({ method: 'GET', url: '/admin/examples/php-client.php' });
  assert.equal(php.statusCode, 200);
  assert.ok(php.body.includes('class AbaPayClient'));
  assert.equal((await P.app.inject({ method: 'GET', url: '/admin/examples/README.md' })).statusCode, 404);
  assert.equal((await P.app.inject({ method: 'GET', url: '/admin/examples/..%2F.env' })).statusCode, 404);
});
