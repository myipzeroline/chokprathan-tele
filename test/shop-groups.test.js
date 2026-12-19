// Shop groups: the superadmin groups shops (one group per shop) and gives staff groups next to single shops; a shop
// put into a group is seen at once by everyone who has the group. Who sees a shop, and why. Against the MariaDB in
// .env, throw-away tables.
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

// payments of $1, $2 and $4: any sum tells which shops it counted
before(async () => {
  try {
    P = await startPlatform(`zzsg_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const shop = async (name, tag, qr, notice, amount) => {
    const m = await P.merchant(name, tag);
    const acct = await P.account(m.id, qr);
    await P.notify(acct.chatId, { amount, shop: notice });
    return { m, acct };
  };
  A = await shop('Shop A', 'shop-a', SHOP_QR_USD, 'BOU BIBI', '1.00');
  B = await shop('Shop B', 'shop-b', makeKhqr('125101107900041', 'SHOP B'), 'SHOP B', '2.00');
  C = await shop('Shop C', 'shop-c', makeKhqr('125101107900042', 'SHOP C'), 'SHOP C', '4.00');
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
const today = async (s) => String(usd((await s.get('/global/summary')).json().data.money)?.today.total ?? '0.00');

let G;
let adm; // platform_admin who sees every shop
let admS;

test("only the superadmin manages groups and a shop's group", async (t) => {
  if (!dbOk) return t.skip();
  const g = await root.send('POST', '/groups', { name: 'G1' });
  assert.equal(g.statusCode, 201, g.body);
  G = g.json().data;
  assert.equal(G.name, 'G1');
  assert.equal((await root.send('POST', '/groups', { name: ' g1 ' })).statusCode, 409, 'the same name, whatever the case and spaces');
  assert.equal((await root.send('POST', '/groups', { name: '   ' })).statusCode, 400);
  adm = await addStaff('adm@platform.test');
  admS = await staffSession(adm);
  assert.equal((await admS.send('POST', '/groups', { name: 'X' })).statusCode, 403);
  assert.equal((await admS.send('PATCH', `/groups/${G.id}`, { name: 'X' })).statusCode, 403);
  assert.equal((await admS.send('DELETE', `/groups/${G.id}`)).statusCode, 403);
  assert.equal((await admS.send('PATCH', `/merchants/${A.m.id}`, { group_id: G.id })).statusCode, 403);
  assert.equal((await admS.send('POST', '/merchants', { name: 'Shop X', owner_email: 'o@shop-x.test', owner_name: 'O', group_id: G.id })).statusCode, 403);
  assert.equal((await admS.send('PATCH', `/merchants/${A.m.id}`, { name: 'Shop A' })).statusCode, 200, 'the rest stays with merchants.edit');
  const set = await root.send('PATCH', `/merchants/${A.m.id}`, { group_id: G.id });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(set.json().data.group_id, G.id);
  assert.equal((await root.send('PATCH', `/merchants/${A.m.id}`, { group_id: 999_999 })).statusCode, 400, 'no such group');
  const renamed = await root.send('PATCH', `/groups/${G.id}`, { name: 'Group One' });
  assert.equal(renamed.json().data.name, 'Group One');
  assert.equal((await root.get('/merchants')).json().data.find((m) => m.id === A.m.id).group_name, 'Group One');
  assert.deepEqual((await root.get('/groups')).json().data.map((x) => [x.name, x.shops]), [['Group One', 1]]);
  const [created] = (await root.get('/logs/changes?action=group.create')).json().data;
  assert.equal(created.target, 'G1');
  const [moved] = (await root.get(`/logs/changes?action=merchant.update&merchant_id=${A.m.id}`)).json().data;
  assert.deepEqual(moved.changes.group_id, [null, G.id]);
});

let grp; // limited by group G
let grpS;

test('a staff member with a group sees its shops, and a shop put into it at once', async (t) => {
  if (!dbOk) return t.skip();
  grp = await addStaff('grp@platform.test', { group_ids: [G.id] });
  assert.deepEqual(grp.data.group_ids, [G.id]);
  assert.equal(grp.data.merchant_ids, null);
  grpS = await staffSession(grp);
  assert.deepEqual(ids((await grpS.get('/merchants')).json().data, 'id'), [A.m.id]);
  assert.equal((await grpS.get(`/m/${B.m.id}/summary`)).statusCode, 404);
  assert.equal(await today(grpS), '1.00');
  assert.equal((await grpS.get('/unrouted')).statusCode, 403, 'a group limits like a list');
  assert.equal((await root.send('PATCH', `/merchants/${B.m.id}`, { group_id: G.id })).statusCode, 200);
  assert.equal((await grpS.get(`/m/${B.m.id}/summary`)).statusCode, 200, 'the same session sees the new member');
  assert.equal(await today(grpS), '3.00');
});

test('groups and shops add up; a new choice ends the sessions', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.send('PATCH', `/platform-users/${grp.id}`, { merchant_ids: [C.m.id] })).statusCode, 200);
  assert.equal((await grpS.get('/me')).statusCode, 401);
  grpS = await signIn(grp);
  assert.deepEqual(ids((await grpS.get('/merchants')).json().data, 'id'), [A.m.id, B.m.id, C.m.id]);
  assert.equal(await today(grpS), '7.00');
  const drop = await root.send('PATCH', `/platform-users/${grp.id}`, { group_ids: [] });
  assert.equal(drop.statusCode, 200, drop.body);
  const [row] = await P.audit.list({ action: 'user.update' });
  assert.deepEqual(row.changes.group_ids, [[G.id], []]);
  grpS = await signIn(grp);
  assert.deepEqual(ids((await grpS.get('/merchants')).json().data, 'id'), [C.m.id]);
});

test('deleting a group takes its shops away; someone left with nothing sees no shop', async (t) => {
  if (!dbOk) return t.skip();
  const g2 = (await root.send('POST', '/groups', { name: 'Group Two' })).json().data;
  assert.equal((await root.send('PATCH', `/merchants/${C.m.id}`, { group_id: g2.id })).statusCode, 200);
  const only = await addStaff('only@platform.test', { group_ids: [g2.id] });
  await addStaff('mixed@platform.test', { group_ids: [g2.id], merchant_ids: [A.m.id] });
  const onlyS = await staffSession(only);
  assert.deepEqual(ids((await onlyS.get('/merchants')).json().data, 'id'), [C.m.id]);
  const del = await root.send('DELETE', `/groups/${g2.id}`);
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(del.json().data.shops, 1);
  assert.deepEqual(Object.fromEntries(del.json().data.staff.map((s) => [s.email, s.left_empty])),
    { 'only@platform.test': true, 'mixed@platform.test': false });
  assert.equal((await onlyS.get('/me')).statusCode, 401, 'their groups changed: sign in again');
  const again = await signIn(only);
  assert.deepEqual((await again.get('/merchants')).json().data, [], 'nothing left opens no shop, never every shop');
  assert.equal((await again.get(`/m/${C.m.id}/summary`)).statusCode, 404);
  assert.equal((await P.merchants.getRow(C.m.id)).group_id, null);
  assert.deepEqual((await root.get('/users')).json().data.find((u) => u.id === only.id).group_ids, []);
  const [row] = (await root.get('/logs/changes?action=group.delete')).json().data;
  assert.equal(row.target, 'Group Two');
});

test('a group list holds real groups; something must be chosen', async (t) => {
  if (!dbOk) return t.skip();
  for (const body of [{ group_ids: [999_999] }, { group_ids: [] }, { group_ids: [], merchant_ids: [] }, { group_ids: [0] }]) {
    const r = await root.send('POST', '/platform-users', { email: 'bad-groups@platform.test', name: 'Bad', role: 'platform_finance', ...body });
    assert.equal(r.statusCode, 400, `${JSON.stringify(body)}: ${r.body}`);
  }
  const ok = await root.send('POST', '/platform-users', { email: 'ok-groups@platform.test', name: 'Ok', role: 'platform_finance', group_ids: [], merchant_ids: [A.m.id] });
  assert.equal(ok.statusCode, 201, ok.body);
});

test("limited staff get only their groups' names, counting the shops they see", async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await root.send('POST', '/groups', { name: 'Group Three' })).statusCode, 201);
  const lim = await addStaff('lim@platform.test', { merchant_ids: [A.m.id] });
  const limS = await staffSession(lim);
  assert.deepEqual((await limS.get('/groups')).json().data.map((g) => [g.name, g.shops]), [['Group One', 1]], 'B is in it too, unseen');
  assert.deepEqual((await admS.get('/groups')).json().data.map((g) => [g.name, g.shops]), [['Group One', 2], ['Group Three', 0]]);
  const owner = await P.session(A.m.ownerUser.email, A.m.ownerTemp, { newPassword: 'Owner-password-123' });
  assert.equal((await owner.get('/groups')).statusCode, 403, 'shop users have no groups');
});

test('who sees a shop: every shop, this shop, a group, and what they can open', async (t) => {
  if (!dbOk) return t.skip();
  // A is in "Group One" (first test)
  await addStaff('fin-all@platform.test', { role: 'platform_finance' });
  await addStaff('sup-a@platform.test', { role: 'platform_support', merchant_ids: [A.m.id] });
  await addStaff('ov-g@platform.test', { role: 'platform_custom', permissions: ['platform.overview.view'], group_ids: [G.id] });
  await addStaff('sup-c@platform.test', { role: 'platform_support', merchant_ids: [C.m.id] });
  const r = await root.get(`/m/${A.m.id}/access`);
  assert.equal(r.statusCode, 200, r.body);
  const rows = r.json().data;
  assert.equal(rows[0].superadmin, true, 'the superadmin first');
  const by = Object.fromEntries(rows.map((x) => [x.email, x]));
  const pick = (x) => x && [x.via, x.group_id, x.opens_shop, x.edits_shop, x.reports, x.logs];
  assert.deepEqual(pick(by['root@example.com']), ['all', null, true, true, true, true]);
  assert.deepEqual(pick(by['fin-all@platform.test']), ['all', null, true, false, true, true]);
  assert.deepEqual(pick(by['sup-a@platform.test']), ['shop', null, true, true, true, true]);
  assert.deepEqual(pick(by['ov-g@platform.test']), ['group', G.id, false, false, true, false]);
  assert.equal(by['sup-c@platform.test'], undefined, 'staff of other shops are not listed');
  assert.equal(by['only@platform.test'], undefined, 'nothing left: not listed');
  assert.equal((await admS.get(`/m/${A.m.id}/access`)).statusCode, 403, 'the superadmin only');
});

test("a shop's own people do not see its group", async (t) => {
  if (!dbOk) return t.skip();
  const owner = await P.session(B.m.ownerUser.email, B.m.ownerTemp, { newPassword: 'Owner-password-123' });
  assert.equal('group_id' in (await owner.get(`/m/${B.m.id}`)).json().data, false);
  assert.equal('group_id' in (await owner.get('/me')).json().merchant, false);
  assert.equal((await root.get('/merchants')).json().data.find((m) => m.id === B.m.id).group_id, G.id, 'the superadmin still sees it');
});
