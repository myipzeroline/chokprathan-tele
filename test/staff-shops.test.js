// Platform staff limited to some shops: the superadmin's list (users.merchant_ids), and every route that could show
// another shop's data — shop pages, all-shops reports and CSVs, shop and user lists, logs — kept to that list.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');

let P;
let root;
let A;
let B;
let C;
let dbOk = true;

// TOTP codes are single-use per person and valid for now-1..now+1: hand them out in increasing order.
const lastSteps = new Map();
async function codeFor(secret) {
  const into = Date.now() % 30_000;
  if (into > 27_000) await new Promise((r) => setTimeout(r, 30_050 - into));
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max((lastSteps.get(secret) ?? 0) + 1, now - 1);
  if (step > now + 1) throw new Error('no unused TOTP step left in the window');
  lastSteps.set(secret, step);
  return totpAt(secret, step);
}

// payments of $1, $2 and $4: any sum tells which shops it counted (A + B = $3, all three = $7)
before(async () => {
  try {
    P = await startPlatform(`zzss_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const shop = async (name, tag, qr, notice, amount) => {
    const m = await P.merchant(name, tag);
    const acct = await P.account(m.id, qr);
    const key = await P.key(m.id);
    const { trx } = await P.notify(acct.chatId, { amount, shop: notice });
    return { m, acct, key, trx };
  };
  A = await shop('Shop A', 'shop-a', SHOP_QR_USD, 'BOU BIBI', '1.00');
  B = await shop('Shop B', 'shop-b', makeKhqr('125101107900021', 'SHOP B'), 'SHOP B', '2.00');
  C = await shop('Shop C', 'shop-c', makeKhqr('125101107900022', 'SHOP C'), 'SHOP C', '4.00');
  await P.notify('-100999000777', { amount: '8.00' }); // a group no account owns: money of no shop
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const rootSecret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(rootSecret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(rootSecret) });
});

after(async () => {
  if (dbOk) await P.close();
});

async function addStaff(email, body = {}) {
  const r = await root.send('POST', '/platform-users', { email, name: email.split('@')[0], role: 'platform_admin', ...body });
  assert.equal(r.statusCode, 201, r.body);
  return { id: r.json().data.id, email, temp: r.json().temporary_password, data: r.json().data };
}
async function staffSession(st) {
  const s = await P.session(st.email, st.temp, { newPassword: 'Staff-password-123' });
  st.secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  const enabled = await s.send('POST', '/me/totp/enable', { code: await codeFor(st.secret) });
  assert.equal(enabled.statusCode, 200, enabled.body);
  return s;
}
const signIn = async (st) => P.session(st.email, 'Staff-password-123', { totpCode: await codeFor(st.secret) });
const ids = (rows, key = 'merchant_id') => [...new Set(rows.map((r) => r[key]))].sort((x, y) => x - y);
const usd = (money) => money.find((m) => m.currency === 'USD');

let lim; // platform_admin (every platform right) limited to shops A and B
let limS;
let every; // platform_admin without a list
let everyS;

test('the superadmin limits a staff member to chosen shops', async (t) => {
  if (!dbOk) return t.skip();
  lim = await addStaff('lim@platform.test', { merchant_ids: [B.m.id, A.m.id, A.m.id] });
  assert.deepEqual(lim.data.merchant_ids, [A.m.id, B.m.id], 'sorted, each shop once');
  every = await addStaff('every@platform.test');
  assert.equal(every.data.merchant_ids, null, 'no list: every shop');
  const listed = (await root.get('/users')).json().data;
  assert.deepEqual(listed.find((u) => u.id === lim.id).merchant_ids, [A.m.id, B.m.id]);
  assert.equal(listed.find((u) => u.id === every.id).merchant_ids, null);
  const [row] = (await root.get('/logs/changes?action=user.create')).json().data.filter((r) => r.target === lim.email);
  assert.deepEqual(row.details.merchant_ids, [A.m.id, B.m.id]);
  limS = await staffSession(lim);
  everyS = await staffSession(every);
  const me = (await limS.get('/me')).json().user;
  assert.deepEqual(me.merchant_ids, [A.m.id, B.m.id]);
});

test('a shop list holds real shops, at least one', async (t) => {
  if (!dbOk) return t.skip();
  for (const merchantIds of [[], [999_999], [A.m.id, 999_999], [0], ['x']]) {
    const r = await root.send('POST', '/platform-users', { email: 'bad-list@platform.test', name: 'Bad', role: 'platform_finance', merchant_ids: merchantIds });
    assert.equal(r.statusCode, 400, `${JSON.stringify(merchantIds)}: ${r.body}`);
  }
  const patch = await root.send('PATCH', `/platform-users/${lim.id}`, { merchant_ids: [A.m.id, 999_999] });
  assert.equal(patch.statusCode, 400, patch.body);
  const renamed = await root.send('PATCH', `/platform-users/${lim.id}`, { name: 'Limited' });
  assert.deepEqual(renamed.json().data.merchant_ids, [A.m.id, B.m.id], 'other changes keep the list');
  assert.equal((await limS.get('/me')).statusCode, 200, 'a new name alone keeps the session');
});

test('pages of shops outside the list are not found', async (t) => {
  if (!dbOk) return t.skip();
  for (const path of ['', '/summary', '/transactions', '/dashboard', '/users', '/accounts', '/logs/changes', '/reports/daily']) {
    assert.equal((await limS.get(`/m/${A.m.id}${path}`)).statusCode, 200, `A${path}`);
    assert.equal((await limS.get(`/m/${C.m.id}${path}`)).statusCode, 404, `C${path}`);
  }
  assert.equal((await limS.get(`/m/${B.m.id}/transactions`)).statusCode, 200);
  assert.equal((await limS.send('PATCH', `/m/${C.m.id}`, { name: 'Taken' })).statusCode, 404);
  assert.equal((await limS.send('POST', `/m/${C.m.id}/users`, { email: 'x@shop-c.test', name: 'X', role: 'viewer' })).statusCode, 404);
  assert.equal((await everyS.get(`/m/${C.m.id}/summary`)).statusCode, 200, 'staff without a list open every shop');
});

test('the shop list and shop actions keep to the list', async (t) => {
  if (!dbOk) return t.skip();
  assert.deepEqual(ids((await limS.get('/merchants')).json().data, 'id'), [A.m.id, B.m.id]);
  assert.deepEqual(ids((await everyS.get('/merchants')).json().data, 'id'), [A.m.id, B.m.id, C.m.id]);
  assert.equal((await limS.get(`/merchants/${C.m.id}/accounts`)).statusCode, 404);
  assert.equal((await limS.get(`/merchants/${A.m.id}/accounts`)).statusCode, 200);
  assert.equal((await limS.send('PATCH', `/merchants/${C.m.id}`, { status: 'suspended' })).statusCode, 404);
  assert.equal((await limS.send('POST', `/merchants/${C.m.id}/owner`, { email: 'o@shop-c.test', name: 'O' })).statusCode, 404);
  const rename = await limS.send('PATCH', `/merchants/${A.m.id}`, { name: 'Shop A2' });
  assert.equal(rename.statusCode, 200, rename.body);
  assert.equal((await limS.send('PATCH', `/merchants/${A.m.id}`, { name: 'Shop A' })).statusCode, 200);
  // a new shop is outside every list: only staff who see every shop add shops
  const added = await limS.send('POST', '/merchants', { name: 'Shop D', owner_email: 'owner@shop-d.test', owner_name: 'D' });
  assert.equal(added.statusCode, 403, added.body);
  assert.equal((await P.merchants.list()).some((m) => m.name === 'Shop D'), false);
});

test('all-shops totals add up the listed shops only', async (t) => {
  if (!dbOk) return t.skip();
  const summary = (await limS.get('/global/summary')).json().data;
  assert.equal(String(usd(summary.money).today.total), '3.00');
  assert.equal(summary.unrouted_month, undefined, 'money of no shop is not counted for them');
  assert.equal(String(usd((await everyS.get('/global/summary')).json().data.money).today.total), '7.00');
  assert.equal((await everyS.get('/global/summary')).json().data.unrouted_month, 1);

  const dash = (await limS.get('/global/dashboard')).json();
  assert.equal(usd(dash.money).received.total, '3.00');
  assert.deepEqual(ids(dash.top_shops), [A.m.id, B.m.id]);
  assert.equal(usd((await everyS.get('/global/dashboard')).json().money).received.total, '7.00');

  assert.deepEqual(ids((await limS.get('/global/report')).json().rows), [A.m.id, B.m.id]);
  assert.deepEqual(ids((await limS.get('/global/daily')).json().rows), [A.m.id, B.m.id]);

  const daily = (await limS.get('/global/reports/daily')).json();
  assert.equal(daily.totals.received.total, '3.00');
  assert.deepEqual(ids(daily.rows, 'id'), [A.m.id, B.m.id]);
  assert.equal((await limS.get('/global/reports/monthly')).json().totals.received.total, '3.00');

  const statement = (await limS.get('/global/reports/statement')).json();
  assert.equal(statement.total, 2);
  assert.equal(statement.sum, '3.00');
  assert.deepEqual(ids(statement.data), [A.m.id, B.m.id]);
  assert.equal((await limS.get(`/global/reports/statement?merchant_id=${B.m.id}`)).json().sum, '2.00');
  assert.equal((await limS.get(`/global/reports/statement?merchant_id=${C.m.id}`)).statusCode, 404);

  assert.equal((await limS.get('/global/reports/amounts?kind=received')).json().totals.total, 2);
  assert.equal((await limS.get('/global/reports/amounts?kind=requests')).statusCode, 200);
  assert.equal((await limS.get(`/global/reports/amounts?kind=received&merchant_id=${C.m.id}`)).statusCode, 404);
  assert.equal((await everyS.get('/global/reports/amounts?kind=received')).json().totals.total, 3);
});

test("all-shops CSV files carry the listed shops' rows only", async (t) => {
  if (!dbOk) return t.skip();
  for (const path of ['/global/report.csv', '/global/reports/daily.csv', '/global/reports/statement.csv']) {
    const lim2 = await limS.get(path);
    assert.equal(lim2.statusCode, 200, `${path}: ${lim2.body}`);
    assert.ok(lim2.body.includes('Shop A'), `${path} has Shop A`);
    assert.ok(!lim2.body.includes('Shop C'), `${path} leaves Shop C out`);
    assert.ok((await everyS.get(path)).body.includes('Shop C'), `${path}: positive control`);
  }
  const monthly = await limS.get('/global/reports/monthly.csv');
  assert.equal(monthly.statusCode, 200);
  assert.match(monthly.body, /,USD,2,3\.00,/, "today's line: the two payments of A and B, $3 in all");
});

test('users of other shops and the platform team are not listed', async (t) => {
  if (!dbOk) return t.skip();
  const listed = (await limS.get('/users')).json().data;
  assert.ok(listed.length >= 2);
  for (const u of listed) {
    assert.equal(u.kind, 'shop', u.email);
    assert.ok([A.m.id, B.m.id].includes(u.merchant_id), u.email);
  }
  assert.ok(listed.some((u) => u.id === A.m.ownerUser.id) && listed.some((u) => u.id === B.m.ownerUser.id));
  assert.ok((await everyS.get('/users')).json().data.some((u) => u.id === C.m.ownerUser.id), 'positive control');
});

test('menus about every shop are closed to a list, whatever the role', async (t) => {
  if (!dbOk) return t.skip();
  const me = (await limS.get('/me')).json().user;
  for (const k of ['platform.unrouted.view', 'platform.unrouted.edit', 'platform.system.view']) assert.ok(!me.permissions.includes(k), k);
  assert.ok(me.permissions.includes('platform.logs.view') && me.permissions.includes('platform.shops.edit'));
  assert.equal((await limS.get('/unrouted')).statusCode, 403);
  assert.equal((await limS.get('/system')).statusCode, 403);
  const move = await limS.send('POST', `/transactions/${A.trx}/move`, { merchant_id: B.m.id, account_id: B.acct.id, reason: 'between my shops' });
  assert.equal(move.statusCode, 403, move.body);
  assert.equal((await limS.send('POST', '/logs/verify')).statusCode, 403);
  for (const path of ['/unrouted', '/system']) assert.equal((await everyS.get(path)).statusCode, 200, `${path}: positive control`);
});

test("logs show the listed shops' rows only", async (t) => {
  if (!dbOk) return t.skip();
  const changes = (await limS.get('/logs/changes?limit=500')).json().data;
  assert.deepEqual(ids(changes), [A.m.id, B.m.id], 'no other shop, no platform rows');
  assert.equal((await limS.get(`/logs/changes?merchant_id=${B.m.id}`)).statusCode, 200);
  assert.equal((await limS.get(`/logs/changes?merchant_id=${C.m.id}`)).statusCode, 404);
  const csv = (await limS.get('/logs/changes.csv')).body;
  assert.ok(csv.includes(A.m.code) && !csv.includes(C.m.code), 'the shop codes of merchant.create rows');

  assert.equal((await P.call(A.key, 'GET', '/v1/accounts')).statusCode, 200);
  assert.equal((await P.call(C.key, 'GET', '/v1/accounts')).statusCode, 200);
  const requests = (await limS.get('/logs/requests?kind=api&limit=500')).json().data;
  assert.deepEqual(ids(requests), [A.m.id]);
  assert.equal((await limS.get(`/logs/requests?merchant_id=${C.m.id}`)).statusCode, 404);
  const [cCall] = (await root.get(`/logs/requests?kind=api&merchant_id=${C.m.id}`)).json().data;
  assert.ok(cCall?.request_id, 'positive control: the platform log has C\'s API call');
  assert.ok(!(await limS.get('/logs/requests.csv?kind=api')).body.includes(cCall.request_id));
  assert.ok((await limS.get('/logs/requests.csv?kind=api')).body.includes('/v1/accounts'));
});

test("the platform's people show as platform staff in their logs, themselves by name", async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.get(`/m/${A.m.id}/summary`)).statusCode, 200); // the superadmin's page view in shop A
  assert.equal((await everyS.get(`/m/${B.m.id}/summary`)).statusCode, 200); // another staff member's, in shop B
  for (const path of ['/logs/changes?limit=500', `/m/${A.m.id}/logs/changes?limit=500`]) {
    const rows = (await limS.get(path)).json().data;
    const created = rows.find((r) => r.action === 'merchant.create' && r.merchant_id === A.m.id);
    assert.equal(created?.actor, 'ผู้ดูแลแพลตฟอร์ม', `${path}: the superadmin added the shop`);
    assert.equal(created.ip, null);
    assert.ok(!JSON.stringify(rows).includes('root@example.com'), path);
    assert.ok(rows.some((r) => r.action === 'merchant.update' && r.actor === lim.email), `${path}: their own rename keeps their name`);
  }
  assert.equal((await limS.get(`/logs/changes?actor_type=user&actor_id=${root.user.id}`)).json().data.length, 0);
  for (const path of ['/logs/requests?limit=500', `/m/${A.m.id}/logs/requests?limit=500`]) {
    const people = (await limS.get(path)).json().data.filter((r) => r.actor_type === 'user'); // API keys have ids of their own
    assert.ok(!people.some((r) => [root.user.id, every.id].includes(r.actor_id)), `${path}: other platform people's page views`);
    assert.ok(people.some((r) => r.actor_id === lim.id), `${path}: their own page views stay`);
  }
  const full = (await everyS.get('/logs/changes?limit=500')).json().data;
  assert.ok(full.some((r) => r.actor === 'root@example.com'), 'positive control: staff who see every shop see names');
});

test('a new list ends the sessions and is logged; no list opens every shop again', async (t) => {
  if (!dbOk) return t.skip();
  const r = await root.send('PATCH', `/platform-users/${lim.id}`, { merchant_ids: [A.m.id] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().data.merchant_ids, [A.m.id]);
  assert.equal((await limS.get('/me')).statusCode, 401, 'old session ended');
  const [row] = await P.audit.list({ action: 'user.update' });
  assert.deepEqual(row.changes.merchant_ids, [[A.m.id, B.m.id], [A.m.id]]);
  limS = await signIn(lim);
  assert.equal((await limS.get(`/m/${B.m.id}/summary`)).statusCode, 404);
  assert.equal(String(usd((await limS.get('/global/summary')).json().data.money).today.total), '1.00');

  const all = await root.send('PATCH', `/platform-users/${lim.id}`, { merchant_ids: null });
  assert.equal(all.json().data.merchant_ids, null);
  const [back] = await P.audit.list({ action: 'user.update' });
  assert.deepEqual(back.changes.merchant_ids, [[A.m.id], null]);
  limS = await signIn(lim);
  assert.equal((await limS.get(`/m/${C.m.id}/summary`)).statusCode, 200);
  assert.equal((await limS.get('/unrouted')).statusCode, 200, 'the role\'s own rights are back');
});

test('the user service itself refuses shops outside the list', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.send('PATCH', `/platform-users/${lim.id}`, { merchant_ids: [A.m.id] })).statusCode, 200);
  const actor = await P.users.getById(lim.id);
  await assert.rejects(P.users.createUser({ merchantId: C.m.id, email: 'v@shop-c.test', name: 'V', role: 'viewer' }, actor),
    (err) => err.statusCode === 404);
  await assert.rejects(P.users.resetPassword(C.m.ownerUser.id, actor), (err) => err.statusCode === 404);
  const ok = await P.users.createUser({ merchantId: A.m.id, email: 'v@shop-a.test', name: 'V', role: 'viewer' }, actor);
  assert.equal(ok.user.merchant_id, A.m.id, 'positive control');
});
