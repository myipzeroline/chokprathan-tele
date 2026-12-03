// Platform staff: accounts the superadmin manages, mandatory 2FA, per-menu rights on every platform and shop
// route, and anonymity in shop logs. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');

let P;
let A;
let B;
let root;
let dbOk = true;

// TOTP codes are single-use per person and valid for now-1..now+1: hand them out in increasing order.
const lastSteps = new Map();
async function codeFor(secret) {
  // never hand out a code in the last 3 s of a step: it could expire (now-1 → now-2) before the server checks it
  const into = Date.now() % 30_000;
  if (into > 27_000) await new Promise((r) => setTimeout(r, 30_050 - into));
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max((lastSteps.get(secret) ?? 0) + 1, now - 1);
  if (step > now + 1) throw new Error('no unused TOTP step left in the window');
  lastSteps.set(secret, step);
  return totpAt(secret, step);
}

before(async () => {
  try {
    P = await startPlatform(`zzps_${process.pid}_`);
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
  const rootSecret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(rootSecret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(rootSecret) });
});

after(async () => {
  if (dbOk) await P.close();
});

async function addStaff(email, role, permissions) {
  const r = await root.send('POST', '/platform-users', { email, name: email.split('@')[0], role, ...(permissions && { permissions }) });
  assert.equal(r.statusCode, 201, r.body);
  return { id: r.json().data.id, email, temp: r.json().temporary_password };
}
/** First sign-in: change the temporary password and set up 2FA (the session stays signed in). */
async function staffSession(st) {
  const s = await P.session(st.email, st.temp, { newPassword: 'Staff-password-123' });
  st.secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  const enabled = await s.send('POST', '/me/totp/enable', { code: await codeFor(st.secret) });
  assert.equal(enabled.statusCode, 200, enabled.body);
  return s;
}
const signIn = async (st) => P.session(st.email, 'Staff-password-123', { totpCode: await codeFor(st.secret) });

let fin;
let finS;

// ---------- accounts (Task 2) ----------

test('the superadmin adds platform staff who must change password and set up 2FA first', async (t) => {
  if (!dbOk) return t.skip();
  fin = await addStaff('fin@platform.test', 'platform_finance');
  const s = await P.session(fin.email, fin.temp);
  assert.equal((await s.get('/meta')).json().error, 'password_change_required');
  assert.equal((await s.send('POST', '/me/password', { current: fin.temp, next: 'Staff-password-123' })).statusCode, 200);
  assert.equal((await s.get('/meta')).json().error, 'mfa_setup_required');
  fin.secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await s.send('POST', '/me/totp/enable', { code: await codeFor(fin.secret) })).statusCode, 200);
  const meta = await s.get('/meta');
  assert.equal(meta.statusCode, 200, meta.body);
  assert.equal(meta.json().platform.menus.length, 8);
  const me = (await s.get('/me')).json().user;
  assert.equal(me.kind, 'platform');
  assert.equal(me.role, 'platform_finance');
  assert.ok(me.permissions.includes('platform.reports.view'));
  finS = s;
});

test('only the superadmin manages platform staff', async (t) => {
  if (!dbOk) return t.skip();
  const admin = await addStaff('adm@platform.test', 'platform_admin');
  const as = await staffSession(admin);
  assert.equal((await as.send('POST', '/platform-users', { email: 'x@platform.test', name: 'X', role: 'platform_finance' })).statusCode, 403);
  assert.equal((await as.send('PATCH', `/platform-users/${admin.id}`, { role: 'platform_admin' })).statusCode, 403);
  const su = await root.send('POST', '/platform-users', { email: 'su2@platform.test', name: 'S', role: 'superadmin' });
  assert.equal(su.statusCode, 400);
  assert.equal(su.json().error, 'invalid_role');
  const empty = await root.send('POST', '/platform-users', { email: 'c@platform.test', name: 'C', role: 'platform_custom', permissions: [] });
  assert.equal(empty.statusCode, 400);
  const shopRole = await root.send('POST', '/platform-users', { email: 'o@platform.test', name: 'O', role: 'owner' });
  assert.equal(shopRole.statusCode, 400);
});

test('staff cannot switch off their own 2FA', async (t) => {
  if (!dbOk) return t.skip();
  // a valid code, not taken from the tracker: the server must refuse before it ever looks at the code
  const r = await finS.send('POST', '/me/totp/disable', { password: 'Staff-password-123', code: totpAt(fin.secret, Math.floor(Date.now() / 30_000)) });
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'required');
});

test('rights change take effect on the next request', async (t) => {
  if (!dbOk) return t.skip();
  const r = await root.send('PATCH', `/platform-users/${fin.id}`, { role: 'platform_custom', permissions: ['platform.overview.view'] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().data.custom_permissions, ['platform.overview.view']);
  assert.equal((await finS.get('/meta')).statusCode, 401, 'old session ended');
  const again = await signIn(fin);
  const me = (await again.get('/me')).json().user;
  assert.ok(!me.permissions.includes('platform.reports.view'));
  assert.equal((await again.get('/global/report')).statusCode, 403);
  const [row] = await P.audit.list({ action: 'user.update' });
  assert.deepEqual(row.changes.role, ['platform_finance', 'platform_custom']);
  // back to finance for the next tests
  assert.equal((await root.send('PATCH', `/platform-users/${fin.id}`, { role: 'platform_finance' })).statusCode, 200);
  finS = await signIn(fin);
});

test('the superadmin resets a staff member password and 2FA', async (t) => {
  if (!dbOk) return t.skip();
  const pw = await root.send('POST', `/platform-users/${fin.id}/reset-password`);
  assert.equal(pw.statusCode, 200, pw.body);
  assert.ok(pw.json().temporary_password);
  assert.equal((await finS.get('/meta')).statusCode, 401);
  const r = await root.send('POST', `/platform-users/${fin.id}/reset-2fa`, { reason: 'lost phone' });
  assert.equal(r.statusCode, 200, r.body);
  const [row] = await P.audit.list({ action: 'user.reset_2fa' });
  assert.equal(row.reason, 'lost phone');
  assert.equal(row.merchant_id, null);
  // sign in again from scratch: temporary password, then 2FA setup
  fin.temp = pw.json().temporary_password;
  finS = await staffSession(fin);
  assert.equal((await root.send('POST', `/platform-users/${A.m.ownerUser.id}/reset-2fa`, {})).statusCode, 404, 'shop users are not platform staff');
});

test('a 2FA reset on its own signs the staff member out everywhere', async (t) => {
  if (!dbOk) return t.skip();
  const st = await addStaff('reset2fa@platform.test', 'platform_finance');
  const s = await staffSession(st);
  assert.equal((await s.get('/meta')).statusCode, 200);
  assert.equal((await root.send('POST', `/platform-users/${st.id}/reset-2fa`, {})).statusCode, 200);
  assert.equal((await s.get('/meta')).statusCode, 401, 'the session ended by the 2FA reset itself');
});

// ---------- route guards and shop access (Task 3) ----------

let sup;
let supS;

test('finance staff see reports and shops read-only', async (t) => {
  if (!dbOk) return t.skip();
  const { trx: flagged } = await P.notify(A.acct.chatId, { amount: '6.66', shop: 'OTHER NAME' });
  assert.equal((await finS.get('/global/report')).statusCode, 200);
  assert.equal((await finS.get('/global/summary')).statusCode, 200);
  assert.equal((await finS.get('/merchants')).statusCode, 200);
  assert.equal((await finS.get('/logs/changes')).statusCode, 200);
  assert.equal((await finS.get(`/m/${A.m.id}/transactions`)).statusCode, 200);
  assert.equal((await finS.send('POST', '/merchants', { name: 'X', owner_email: 'x@x.test', owner_name: 'X' })).statusCode, 403);
  assert.equal((await finS.get('/system')).statusCode, 403);
  assert.equal((await finS.get('/users')).statusCode, 403);
  assert.equal((await finS.send('PATCH', `/m/${A.m.id}`, { name: 'Nope' })).statusCode, 403);
  assert.equal((await finS.send('POST', `/m/${A.m.id}/transactions/${flagged}/review`, { reason: 'looks fine' })).statusCode, 403);
});

test('support staff manage inside shops and move payments', async (t) => {
  if (!dbOk) return t.skip();
  sup = await addStaff('sup@platform.test', 'platform_support');
  supS = await staffSession(sup);
  assert.equal((await supS.send('PATCH', `/m/${A.m.id}`, { name: 'Shop A by support' })).statusCode, 200);
  const { trx: unrouted } = await P.notify('-100999000333', { amount: '8.88' });
  const moved = await supS.send('POST', `/transactions/${unrouted}/move`, { merchant_id: A.m.id, account_id: A.acct.id, reason: 'belongs to A' });
  assert.equal(moved.statusCode, 200, moved.body);
  const owner = await supS.send('POST', `/m/${A.m.id}/users`, { email: 'owner2@shop-a.test', name: 'Owner Two', role: 'owner' });
  assert.equal(owner.statusCode, 201, owner.body);
  assert.equal((await supS.get('/users')).statusCode, 200);
  assert.equal((await supS.get('/global/report')).statusCode, 403);
  assert.equal((await supS.get('/global/summary')).statusCode, 200, 'the support home page');
  assert.equal((await supS.get('/global/daily')).statusCode, 403, 'per-shop daily rows belong to the all-shops report');
});

test('users.edit alone cannot hand out owner', async (t) => {
  if (!dbOk) return t.skip();
  const ue = await addStaff('ue@platform.test', 'platform_custom', ['platform.users.edit']);
  const ueS = await staffSession(ue);
  const ok = await ueS.send('POST', `/m/${A.m.id}/users`, { email: 'helper@shop-a.test', name: 'Helper', role: 'custom', permissions: ['users.view'] });
  assert.equal(ok.statusCode, 201, ok.body);
  const own = await ueS.send('POST', `/m/${A.m.id}/users`, { email: 'boss@shop-a.test', name: 'Boss', role: 'owner' });
  assert.equal(own.statusCode, 403);
  assert.equal(own.json().error, 'cannot_assign');
  assert.equal((await ueS.send('PATCH', `/m/${A.m.id}/users/${ok.json().data.id}`, { role: 'owner' })).statusCode, 403);
});

test('staff without shop rights cannot open a shop', async (t) => {
  if (!dbOk) return t.skip();
  const ov = await addStaff('ov@platform.test', 'platform_custom', ['platform.overview.view']);
  const ovS = await staffSession(ov);
  assert.equal((await ovS.get('/global/summary')).statusCode, 200);
  assert.equal((await ovS.get(`/m/${A.m.id}`)).statusCode, 404);
});

test('the shop in the URL decides where a new user goes', async (t) => {
  if (!dbOk) return t.skip();
  const r = await supS.send('POST', `/m/${A.m.id}/users`, { email: 'sneaky@shop-b.test', name: 'Sneaky', role: 'viewer', merchantId: B.m.id });
  assert.equal(r.statusCode, 400, r.body);
  const orphan = await supS.send('POST', `/m/${A.m.id}/users`, { email: 'orphan@shop-a.test', name: 'Orphan', role: 'viewer', merchantId: '0' });
  assert.equal(orphan.statusCode, 400, orphan.body);
  assert.equal((await P.users.listUsers(B.m.id)).some((u) => u.email === 'sneaky@shop-b.test'), false);
});

test('platform staff are not reachable through shop routes', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await supS.send('POST', `/m/${A.m.id}/users/${fin.id}/reset-2fa`, {})).statusCode, 404);
  assert.equal((await supS.send('PATCH', `/m/${A.m.id}/users/${fin.id}`, { name: 'x' })).statusCode, 404);
});

// ---------- shop logs (Task 4) ----------

let ownerA;
const renamedBySupport = (rows) => rows.find((r) => r.changes?.name?.[1] === 'Shop A by support');

test("staff changes and page views are hidden from shops like the superadmin's", async (t) => {
  if (!dbOk) return t.skip();
  ownerA = await P.session(A.m.ownerUser.email, A.m.ownerTemp, { newPassword: 'Owner-password-123' });
  const row = renamedBySupport((await ownerA.get(`/m/${A.m.id}/logs/changes?action=merchant.update`)).json().data);
  assert.ok(row, 'the rename is in the shop log');
  assert.equal(row.actor, 'ผู้ดูแลแพลตฟอร์ม');
  assert.equal(row.ip, null);
  assert.equal(row.actor_id, null);
  assert.equal((await supS.get(`/m/${A.m.id}/summary`)).statusCode, 200);
  const reqs = (await ownerA.get(`/m/${A.m.id}/logs/requests?limit=500`)).json().data;
  assert.ok(reqs.length > 0);
  assert.ok(!reqs.some((r) => r.actor_id === sup.id), 'staff page views are not shown');
  const platformView = (await root.get(`/logs/requests?merchant_id=${A.m.id}&limit=500`)).json().data;
  assert.ok(platformView.some((r) => r.actor_id === sup.id), 'positive control: the platform log has that page view');
  assert.ok(reqs.some((r) => r.actor_type == null || r.actor_type === 'api_key' || r.actor_id === A.m.ownerUser.id), 'shop rows remain');
  const byEmail = (await ownerA.get(`/m/${A.m.id}/logs/changes?q=${encodeURIComponent(sup.email)}`)).json().data;
  assert.ok(!byEmail.some((r) => r.actor === 'ผู้ดูแลแพลตฟอร์ม'), JSON.stringify(byEmail));
  assert.equal((await ownerA.get(`/m/${A.m.id}/logs/changes?actor_type=user&actor_id=${sup.id}`)).json().data.length, 0);
});

test('a disabled staff account stays anonymised', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.send('PATCH', `/platform-users/${sup.id}`, { status: 'disabled' })).statusCode, 200);
  const row = renamedBySupport((await ownerA.get(`/m/${A.m.id}/logs/changes?action=merchant.update`)).json().data);
  assert.equal(row.actor, 'ผู้ดูแลแพลตฟอร์ม');
});

test('platform staff cannot issue API keys or webhook secrets either', async (t) => {
  if (!dbOk) return t.skip();
  const s2 = await addStaff('sup2@platform.test', 'platform_support');
  const s2S = await staffSession(s2);
  assert.equal((await s2S.send('POST', `/m/${A.m.id}/api-keys`, { name: 'staff key' })).statusCode, 403);
  assert.equal((await s2S.send('PUT', `/m/${A.m.id}/webhook`, { url: 'https://d.example/hook' })).statusCode, 403);
  assert.equal((await s2S.send('POST', `/m/${A.m.id}/webhook/rotate`)).statusCode, 403);
  assert.equal((await s2S.get(`/m/${A.m.id}/api-keys`)).statusCode, 200, 'staff can still see them');
});

// ---------- fixes from the final review ----------

let mvS;

test('nobody takes over a user who holds more rights than they do', async (t) => {
  if (!dbOk) return t.skip();
  const mgr = await root.send('POST', `/m/${A.m.id}/users`, { email: 'mgr@shop-a.test', name: 'Mgr', role: 'manager' });
  assert.equal(mgr.statusCode, 201, mgr.body);
  const mgrId = mgr.json().data.id;
  const ue2 = await addStaff('ue2@platform.test', 'platform_custom', ['platform.users.edit']);
  const ue2S = await staffSession(ue2);
  for (const path of ['reset-password', 'reset-2fa']) {
    assert.equal((await ue2S.send('POST', `/m/${A.m.id}/users/${mgrId}/${path}`, {})).statusCode, 403, path);
  }
  assert.equal((await ue2S.send('PATCH', `/m/${A.m.id}/users/${mgrId}`, { email: 'evil@x.test' })).statusCode, 403);
  assert.equal((await ue2S.send('PATCH', `/m/${A.m.id}/users/${mgrId}`, { status: 'disabled' })).statusCode, 403);
  // someone whose rights are within the staff member's own may still be managed
  const helper = await ue2S.send('POST', `/m/${A.m.id}/users`, { email: 'helper2@shop-a.test', name: 'Helper2', role: 'custom', permissions: ['users.view'] });
  assert.equal(helper.statusCode, 201, helper.body);
  assert.equal((await ue2S.send('POST', `/m/${A.m.id}/users/${helper.json().data.id}/reset-password`, {})).statusCode, 200);
  // the same rule inside a shop: a limited helper cannot reset a viewer who can see more than they can
  const shopHelper = await ownerA.send('POST', `/m/${A.m.id}/users`, { email: 'boss-helper@shop-a.test', name: 'BH', role: 'custom', permissions: ['overview.view', 'users.view', 'users.manage'] });
  const viewer = await ownerA.send('POST', `/m/${A.m.id}/users`, { email: 'viewer9@shop-a.test', name: 'V9', role: 'viewer' });
  const bh = await P.session('boss-helper@shop-a.test', shopHelper.json().temporary_password, { newPassword: 'Helper-password-123' });
  assert.equal((await bh.send('POST', `/m/${A.m.id}/users/${viewer.json().data.id}/reset-password`, {})).statusCode, 403);
});

test('the unrouted right only moves payments that belong to no shop', async (t) => {
  if (!dbOk) return t.skip();
  const mv = await addStaff('mv@platform.test', 'platform_custom', ['platform.unrouted.edit']);
  mvS = await staffSession(mv);
  const { trx: inShop } = await P.notify(A.acct.chatId, { amount: '5.55' });
  const blocked = await mvS.send('POST', `/transactions/${inShop}/move`, { merchant_id: B.m.id, account_id: B.acct.id, reason: 'not mine to move' });
  assert.equal(blocked.statusCode, 403, blocked.body);
  const { trx: loose } = await P.notify('-100999000444', { amount: '5.56' });
  const ok = await mvS.send('POST', `/transactions/${loose}/move`, { merchant_id: B.m.id, account_id: B.acct.id, reason: 'found its shop' });
  assert.equal(ok.statusCode, 200, ok.body);
});

test('staff who may move payments can list a shop accounts for it', async (t) => {
  if (!dbOk) return t.skip();
  const res = await mvS.get(`/merchants/${A.m.id}/accounts`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().data[0].id, A.acct.id);
  assert.ok(res.json().data[0].label && res.json().data[0].khqr_name);
  const lg = await addStaff('lg@platform.test', 'platform_custom', ['platform.logs.view']);
  const lgS = await staffSession(lg);
  assert.equal((await lgS.get(`/merchants/${A.m.id}/accounts`)).statusCode, 403);
});

test('merchants.edit adds shops, and owners only to shops that have nobody yet', async (t) => {
  if (!dbOk) return t.skip();
  const me = await addStaff('me@platform.test', 'platform_custom', ['platform.merchants.edit']);
  const meS = await staffSession(me);
  const shop = await meS.send('POST', '/merchants', { name: 'Shop M', owner_email: 'owner@shop-m.test', owner_name: 'Owner M' });
  assert.equal(shop.statusCode, 201, shop.body);
  // another owner in a shop that has people would hand the staff member a way into that shop
  const second = await meS.send('POST', `/merchants/${shop.json().data.id}/owner`, { email: 'owner2@shop-m.test', name: 'Owner M2' });
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json().error, 'has_users');
  assert.equal((await meS.send('POST', `/merchants/${A.m.id}/owner`, { email: 'owner9@shop-a.test', name: 'A9' })).statusCode, 409);
  const nobody = await P.pool.query(`INSERT INTO ${P.tables.merchants} (code, name) VALUES ('MNOBODY1', 'Shop Nobody')`);
  const emptyId = Number(nobody.insertId);
  assert.equal((await finS.send('POST', `/merchants/${emptyId}/owner`, { email: 'x@shop-n.test', name: 'X' })).statusCode, 403);
  const first = await meS.send('POST', `/merchants/${emptyId}/owner`, { email: 'owner@shop-n.test', name: 'Owner N' });
  assert.equal(first.statusCode, 201, first.body);
  assert.ok(first.json().temporary_password);
  assert.equal(first.json().data.role, 'owner');
  assert.equal((await meS.send('POST', '/merchants/999999/owner', { email: 'ghost@x.test', name: 'G' })).statusCode, 404);
});

// ---------- minor fixes ----------

test('staff without the merchants menu get only shop names and codes', async (t) => {
  if (!dbOk) return t.skip();
  const lg3 = await addStaff('lg3@platform.test', 'platform_custom', ['platform.logs.view']);
  const lg3S = await staffSession(lg3);
  const rows = (await lg3S.get('/merchants')).json().data;
  assert.ok(rows.length >= 2);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['code', 'id', 'name', 'status']);
  const full = (await finS.get('/merchants')).json().data;
  assert.ok('webhook_url' in full[0] && 'users' in full[0], 'the merchants menu still sees everything');
});

test('staff accounts log their granted menus; presets take no permission list', async (t) => {
  if (!dbOk) return t.skip();
  const c = await addStaff('menus@platform.test', 'platform_custom', ['platform.logs.view', 'platform.users.edit']);
  const [row] = (await root.get('/logs/changes?action=user.create')).json().data.filter((r) => r.target === 'menus@platform.test');
  assert.deepEqual(row.details.permissions, ['platform.users.view', 'platform.users.edit', 'platform.logs.view']);
  const preset = await root.send('POST', '/platform-users', { email: 'preset@platform.test', name: 'Preset', role: 'platform_finance', permissions: ['platform.logs.view'] });
  assert.equal(preset.statusCode, 400, preset.body);
  const patch = await root.send('PATCH', `/platform-users/${c.id}`, { role: 'platform_finance', permissions: ['platform.logs.view'] });
  assert.equal(patch.statusCode, 400, patch.body);
  assert.equal((await root.send('PATCH', `/platform-users/${c.id}`, { role: 'platform_finance' })).statusCode, 200, 'a preset alone is fine');
});

test("a staff member's log search is not shown to the shop", async (t) => {
  if (!dbOk) return t.skip();
  const s3 = await addStaff('sup3@platform.test', 'platform_support');
  const s3S = await staffSession(s3);
  const res = await s3S.get(`/m/${A.m.id}/logs/changes.csv?q=${encodeURIComponent(s3.email)}`);
  assert.equal(res.statusCode, 200, res.body);
  const [row] = (await ownerA.get(`/m/${A.m.id}/logs/changes?action=logs.export`)).json().data;
  assert.ok(row, 'the shop still sees that its log was exported');
  assert.ok(!JSON.stringify(row).includes(s3.email), JSON.stringify(row.details));
});

test('a custom role with one right opens that menu and nothing else', async (t) => {
  if (!dbOk) return t.skip();
  const probes = {
    'platform.overview.view': '/global/summary',
    'platform.reports.view': '/global/report',
    'platform.users.view': '/users',
    'platform.unrouted.view': '/unrouted',
    'platform.logs.view': '/logs/changes',
    'platform.system.view': '/system',
    'platform.shops.view': `/m/${A.m.id}/summary`,
  };
  for (const [right, open] of Object.entries(probes)) {
    const st = await addStaff(`one-${right.split('.')[1]}@platform.test`, 'platform_custom', [right]);
    const s = await staffSession(st);
    assert.equal((await s.get(open)).statusCode, 200, `${right} opens ${open}`);
    for (const [other, closed] of Object.entries(probes)) {
      if (other === right) continue;
      const status = (await s.get(closed)).statusCode;
      assert.ok([403, 404].includes(status), `${right} must not open ${closed} (got ${status})`);
    }
  }
});
