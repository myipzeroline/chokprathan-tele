// The superadmin's shop tools: moving an unused bank account (with its payments, unread messages and waiting
// notices) to another shop, and deleting a suspended shop with a backup. Against the MariaDB in .env, throw-away
// tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { startPlatform, SHOP_QR_USD, makeKhqr, abaText, newTrx, later } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');

let P;
let su;
let root;
let A;
let B;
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

before(async () => {
  try {
    P = await startPlatform(`zzsa_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  su = await P.ensureSuperadmin();
  A = { m: await P.merchant('Shop A', 'shop-a') };
  B = { m: await P.merchant('Shop B', 'shop-b') };
  A.acct = await P.account(A.m.id, SHOP_QR_USD);
  B.acct = await P.account(B.m.id, makeKhqr('125101107900050', 'SHOP B'));
  await P.merchants.setFeeRate(A.m.id, '1.000', su);
  await P.merchants.setFeeRate(B.m.id, '0.500', su);
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
});

after(async () => {
  if (dbOk) await P.close();
});

const one = async (sql, params) => (await P.pool.query(sql, params))[0];
const txRow = (trx) => one(`SELECT merchant_id, account_id, fee FROM ${P.tables.tx} WHERE trx_id = ?`, [trx]);
const request = (merchantId, account, amount) => P.intents.create({ merchantId, account, input: { amount, currency: 'USD' } });

// ---------- moving a bank account ----------

let X; // an account added to shop A by mistake, never used for a request
let staleX; // X as shop A knew it before the move

test('an unused account moves with its payments, messages and waiting notices; both shops log it', async (t) => {
  if (!dbOk) return t.skip();
  X = await P.account(A.m.id, makeKhqr('125101107900051', 'X SHOP'), { label: 'X' });
  staleX = await P.merchants.accountForPayment(A.m.id, X.id);
  const { trx } = await P.notify(X.chatId, { amount: '10.00', shop: 'X SHOP' });
  assert.equal((await txRow(trx)).fee, '0.10', 'at shop A, 1%');
  const odd = await P.pipeline.submit({
    text: 'odd text from the bank', receivedAt: new Date(), source: 'telegram_bot', tgChatId: X.chatId, tgMessageId: 9001,
    merchantId: A.m.id, accountId: X.id, bank: 'ABA',
  });
  assert.equal(odd.status, 'unparsed');
  await P.outbox.add({ chatId: X.chatId, merchantId: A.m.id, kind: 'text', body: 'a notice still waiting' });

  const pre = await root.get(`/accounts/${X.id}/move-preview?merchant_id=${B.m.id}`);
  assert.equal(pre.statusCode, 200, pre.body);
  const p = pre.json().data;
  assert.deepEqual([p.can_move, p.why, p.requests, p.payments.count, p.payments.money, p.unparsed],
    [true, null, 0, 1, [{ currency: 'USD', total: '10.00' }], 1]);
  assert.deepEqual([p.from.id, p.to.id], [A.m.id, B.m.id]);

  const r = await root.send('POST', `/accounts/${X.id}/move`, { merchant_id: B.m.id, reason: 'added to the wrong shop' });
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json().data;
  assert.deepEqual([d.payments, d.unparsed, d.notices], [1, 1, 1]);
  assert.equal((await one(`SELECT merchant_id FROM ${P.tables.accounts} WHERE id = ?`, [X.id])).merchant_id, B.m.id);
  assert.deepEqual(await txRow(trx), { merchant_id: B.m.id, account_id: X.id, fee: '0.05' }, 'the new shop, at its 0.5%');
  assert.equal((await one(`SELECT merchant_id FROM ${P.tables.unparsed} WHERE account_id = ?`, [X.id])).merchant_id, B.m.id);
  assert.equal((await one(`SELECT merchant_id FROM ${P.tables.tgOutbox} WHERE chat_id = ?`, [X.chatId])).merchant_id, B.m.id);
  assert.equal((await P.merchants.resolveChat(X.chatId)).merchantId, B.m.id, 'the group now pays shop B');
  for (const shop of [A, B]) {
    const [row] = await P.audit.list({ merchantId: shop.m.id, action: 'account.update' });
    assert.deepEqual(row?.changes?.merchant_id, [A.m.id, B.m.id], `logged in ${shop.m.name}`);
    assert.equal(row.reason, 'added to the wrong shop');
  }
  const file = path.join(P.backupDir, d.backup);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const backup = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(backup.kind, 'move');
  assert.deepEqual(backup.tables.transactions.map((x) => [x.trx_id, x.merchant_id]), [[trx, A.m.id]], 'the rows as they were');
});

test('after the move its group pays the new shop', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await P.notify(X.chatId, { amount: '2.00', shop: 'X SHOP' });
  assert.deepEqual(await txRow(trx), { merchant_id: B.m.id, account_id: X.id, fee: '0.01' });
});

test('a payment stored from the old cache is swept to the new shop', async (t) => {
  if (!dbOk) return t.skip();
  const trx = newTrx();
  await P.pipeline.submit({
    text: abaText({ amount: '4.00', trx, shop: 'X SHOP' }), receivedAt: new Date(), source: 'telegram_bot', tgChatId: X.chatId,
    tgMessageId: 9002, merchantId: A.m.id, accountId: X.id, expectedName: 'X SHOP', bank: 'ABA', expectedBank: 'ABA',
  });
  assert.equal((await txRow(trx)).merchant_id, A.m.id, 'stored with the old shop');
  assert.equal(await P.shopAdmin.sweepAccount(X.id, A.m.id, B.m.id), 1);
  assert.deepEqual(await txRow(trx), { merchant_id: B.m.id, account_id: X.id, fee: '0.02' });
});

test('a request cannot be made on an account that left the shop', async (t) => {
  if (!dbOk) return t.skip();
  await assert.rejects(request(A.m.id, staleX, '5.00'), (err) => err.code === 'account_not_found');
  assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${P.tables.intents} WHERE account_id = ?`, [X.id])).n), 0);
});

test('a request made while the account moves waits for it, then is refused', async (t) => {
  if (!dbOk) return t.skip();
  const Z = await P.account(A.m.id, makeKhqr('125101107900053', 'Z SHOP'), { label: 'Z' });
  const staleZ = await P.merchants.accountForPayment(A.m.id, Z.id);
  const conn = await P.pool.getConnection();
  try {
    // what moveAccount holds: the account row, already given to shop B, not yet committed
    await conn.beginTransaction();
    await conn.query(`SELECT id FROM ${P.tables.accounts} WHERE id = ? FOR UPDATE`, [Z.id]);
    await conn.query(`UPDATE ${P.tables.accounts} SET merchant_id = ? WHERE id = ?`, [B.m.id, Z.id]);
    const creating = request(A.m.id, staleZ, '6.00').then(() => 'created', (err) => err.code);
    await later(400);
    await conn.commit();
    assert.equal(await creating, 'account_not_found');
  } finally {
    conn.release();
  }
  assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${P.tables.intents} WHERE account_id = ?`, [Z.id])).n), 0);
});

test('an account the old shop has used does not move', async (t) => {
  if (!dbOk) return t.skip();
  const Y = await P.account(A.m.id, makeKhqr('125101107900052', 'Y SHOP'), { label: 'Y' });
  await request(A.m.id, await P.merchants.accountForPayment(A.m.id, Y.id), '3.00');
  const pre = (await root.get(`/accounts/${Y.id}/move-preview?merchant_id=${B.m.id}`)).json().data;
  assert.deepEqual([pre.can_move, pre.why, pre.requests], [false, 'has_requests', 1]);
  const r = await root.send('POST', `/accounts/${Y.id}/move`, { merchant_id: B.m.id, reason: 'wrong shop' });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().error, 'has_requests');
  assert.equal((await one(`SELECT merchant_id FROM ${P.tables.accounts} WHERE id = ?`, [Y.id])).merchant_id, A.m.id);
});

test('the same shop, an unknown shop or account, or no reason is refused; staff never move accounts', async (t) => {
  if (!dbOk) return t.skip();
  const same = await root.send('POST', `/accounts/${X.id}/move`, { merchant_id: B.m.id, reason: 'already there' });
  assert.equal(same.statusCode, 409, same.body);
  assert.equal(same.json().error, 'same_shop');
  assert.equal((await root.send('POST', `/accounts/${X.id}/move`, { merchant_id: 999_999, reason: 'nowhere' })).statusCode, 404);
  assert.equal((await root.send('POST', '/accounts/999999/move', { merchant_id: A.m.id, reason: 'nothing' })).statusCode, 404);
  assert.equal((await root.send('POST', `/accounts/${X.id}/move`, { merchant_id: A.m.id, reason: ' ' })).statusCode, 400);
  const r = await root.send('POST', '/platform-users', { email: 'adm@platform.test', name: 'adm', role: 'platform_admin' });
  const s = await P.session('adm@platform.test', r.json().temporary_password, { newPassword: 'Staff-password-123' });
  const secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  await s.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  assert.equal((await s.get(`/accounts/${X.id}/move-preview?merchant_id=${A.m.id}`)).statusCode, 403);
  assert.equal((await s.send('POST', `/accounts/${X.id}/move`, { merchant_id: A.m.id, reason: 'staff try' })).statusCode, 403);
});

// ---------- deleting a shop ----------

let qrSeq = 60;
/** A suspended shop with a row in every table it owns: account + group, people, API key, request, payments, ... */
async function shopWithData(name, tag, { payments = 1 } = {}) {
  const m = await P.merchant(name, tag);
  const qrName = `${tag.toUpperCase()} SHOP`;
  const acct = await P.account(m.id, makeKhqr(`1251011079000${qrSeq++}`, qrName));
  const key = await P.key(m.id);
  await P.users.createUser({ merchantId: m.id, email: `viewer@${tag}.test`, name: 'Viewer', role: 'viewer' }, su);
  const made = await P.call(key, 'POST', '/v1/payments', { amount: '7.00', currency: 'USD', account_id: acct.id }, { headers: { 'idempotency-key': `${tag}-1` } });
  assert.equal(made.statusCode, 201, made.body);
  const trx = [];
  for (let i = 0; i < payments; i++) trx.push((await P.notify(acct.chatId, { amount: `1.0${i}`, shop: qrName })).trx);
  await P.pipeline.submit({
    text: 'odd text from the bank', receivedAt: new Date(), source: 'telegram_bot', tgChatId: acct.chatId, tgMessageId: 9100 + qrSeq,
    merchantId: m.id, accountId: acct.id, bank: 'ABA',
  });
  await P.outbox.add({ chatId: acct.chatId, merchantId: m.id, kind: 'text', body: 'waiting notice' });
  await P.merchants.update(m.id, { status: 'suspended' }, su);
  return { m: { ...m, status: 'suspended' }, acct, key, trx, qr: makeKhqr(`1251011079000${qrSeq - 1}`, qrName) };
}
const OWNED = ['accounts', 'users', 'apiKeys', 'idempotency', 'intents', 'tx', 'unparsed', 'tgOutbox'];
const counts = async (mid) => Object.fromEntries(await Promise.all(OWNED.map(async (t) => [t,
  Number((await one(`SELECT COUNT(*) AS n FROM ${P.tables[t]} WHERE merchant_id = ?`, [mid])).n)])));

let D;
let deleted;

test('only a suspended shop, with its code typed and a reason; staff never delete', async (t) => {
  if (!dbOk) return t.skip();
  D = await shopWithData('Shop D', 'shop-d', { payments: 2 });
  const active = await root.send('POST', `/merchants/${A.m.id}/delete`, { code: A.m.code, reason: 'not a test shop' });
  assert.equal(active.statusCode, 409, active.body);
  assert.equal(active.json().error, 'not_suspended');
  const wrong = await root.send('POST', `/merchants/${D.m.id}/delete`, { code: 'MXXXXXXX', reason: 'test shop' });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, 'wrong_code');
  assert.equal((await root.send('POST', `/merchants/${D.m.id}/delete`, { code: D.m.code, reason: ' ' })).statusCode, 400);
  assert.equal((await root.send('POST', '/merchants/999999/delete', { code: 'M2222222', reason: 'nothing here' })).statusCode, 404);
  const r = await root.send('POST', '/platform-users', { email: 'adm2@platform.test', name: 'adm2', role: 'platform_admin' });
  const s = await P.session('adm2@platform.test', r.json().temporary_password, { newPassword: 'Staff-password-123' });
  const secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  await s.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  assert.equal((await s.get(`/merchants/${D.m.id}/delete-preview`)).statusCode, 403);
  assert.equal((await s.send('POST', `/merchants/${D.m.id}/delete`, { code: D.m.code, reason: 'staff try' })).statusCode, 403);
  assert.equal((await s.get('/backups')).statusCode, 403);
  assert.deepEqual(Object.values(await counts(D.m.id)).every((n) => n > 0), true, 'nothing deleted');
});

test('every row of the shop goes, into a backup without secrets; staff lists lose it', async (t) => {
  if (!dbOk) return t.skip();
  const only = await root.send('POST', '/platform-users', { email: 'only-d@platform.test', name: 'Only D', role: 'platform_finance', merchant_ids: [D.m.id] });
  const two = await root.send('POST', '/platform-users', { email: 'two@platform.test', name: 'Two', role: 'platform_finance', merchant_ids: [A.m.id, D.m.id] });
  const before = await counts(D.m.id);
  const pre = (await root.get(`/merchants/${D.m.id}/delete-preview`)).json().data;
  assert.equal(pre.can_delete, true);
  assert.deepEqual(pre.counts, { accounts: 1, users: 2, api_keys: 1, idempotency: 1, requests: 1, payments: 2, unparsed: 1, notices: 1 });
  assert.deepEqual(pre.money, [{ currency: 'USD', count: 2, total: '2.01' }]);
  assert.deepEqual(pre.staff.map((x) => [x.email, x.left_empty]).sort(), [['only-d@platform.test', true], ['two@platform.test', false]]);

  const r = await root.send('POST', `/merchants/${D.m.id}/delete`, { code: D.m.code, reason: 'test shop, not used' });
  assert.equal(r.statusCode, 200, r.body);
  deleted = r.json().data;
  assert.deepEqual(Object.values(await counts(D.m.id)), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(await P.merchants.getRow(D.m.id), null);
  const file = path.join(P.backupDir, deleted.backup);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  const backup = JSON.parse(text);
  assert.equal(backup.kind, 'shop');
  assert.equal(backup.merchant.code, D.m.code);
  const inBackup = Object.fromEntries(Object.entries({ accounts: 'accounts', users: 'users', apiKeys: 'api_keys', idempotency: 'idempotency',
    intents: 'intents', tx: 'transactions', unparsed: 'unparsed', tgOutbox: 'tg_outbox' }).map(([k, v]) => [k, backup.tables[v].length]));
  assert.deepEqual(inBackup, before, 'every row is in the backup');
  for (const u of backup.tables.users) assert.equal(u.password_hash, '(removed)');
  for (const k of backup.tables.api_keys) assert.equal(k.secret_enc, '(removed)');
  const owner = await P.users.getById(D.m.ownerUser.id);
  assert.equal(owner, null, 'the shop users are gone');
  const staff = Object.fromEntries((await root.get('/users')).json().data.filter((u) => u.kind === 'platform').map((u) => [u.email, u.merchant_ids]));
  assert.deepEqual(staff['only-d@platform.test'], [], 'nothing left: no shop, never every shop');
  assert.deepEqual(staff['two@platform.test'], [A.m.id]);
  assert.deepEqual([only.statusCode, two.statusCode], [201, 201]);
});

test('the change log and request log keep the shop; the delete is logged', async (t) => {
  if (!dbOk) return t.skip();
  const rows = await P.audit.list({ merchantId: D.m.id, limit: 500 });
  const del = rows.find((x) => x.action === 'merchant.delete');
  assert.equal(del?.reason, 'test shop, not used');
  assert.equal(del.details.backup, deleted.backup);
  assert.ok(rows.some((x) => x.action === 'merchant.create'), 'older rows stay');
  await P.requestLog.flush();
  assert.ok((await P.requestLog.list({ merchantId: D.m.id, kinds: ['api'] })).length > 0, 'its API calls stay in the request log');
});

test('its QR and Telegram group can go to another shop at once', async (t) => {
  if (!dbOk) return t.skip();
  const a = await P.merchants.createAccount(A.m.id, { label: 'from D', khqr: D.qr }, su);
  const { code } = await P.merchants.createPairingCode(a.id, A.m.id, su);
  const paired = await P.merchants.pairChat(code, { chatId: D.acct.chatId, title: 'D group' });
  assert.equal(paired.telegram.chat_id, String(D.acct.chatId));
  // put it back to no shop for the next test: unlink the group again
  await P.merchants.unlinkChat(a.id, A.m.id, su);
});

test('money in its old groups afterwards is money of no shop; the sweep leaves none with the deleted shop', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await P.notify(D.acct.chatId, { amount: '3.33', shop: 'SHOP-D SHOP' });
  assert.deepEqual(await txRow(trx), { merchant_id: null, account_id: null, fee: null });
  const stale = newTrx();
  await P.pipeline.submit({
    text: abaText({ amount: '4.44', trx: stale, shop: 'SHOP-D SHOP' }), receivedAt: new Date(), source: 'telegram_bot', tgChatId: D.acct.chatId,
    tgMessageId: 9300, merchantId: D.m.id, accountId: D.acct.id, expectedName: 'SHOP-D SHOP', bank: 'ABA', expectedBank: 'ABA',
  });
  assert.equal((await txRow(stale)).merchant_id, D.m.id, 'stored from the old cache with the deleted shop');
  assert.equal(await P.shopAdmin.sweepDeleted(D.m.id), 1);
  assert.deepEqual(await txRow(stale), { merchant_id: null, account_id: null, fee: null });
  assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${P.tables.tx} WHERE merchant_id = ?`, [D.m.id])).n), 0);
});

test('an unwritable backup folder deletes nothing', async (t) => {
  if (!dbOk) return t.skip();
  const E = await shopWithData('Shop E', 'shop-e');
  const blocker = path.join(path.dirname(P.backupDir), 'a-file');
  fs.writeFileSync(blocker, 'not a folder');
  const { ShopAdmin } = await import('../src/shop-admin.js');
  const broken = new ShopAdmin({ pool: P.pool, tables: P.tables, audit: P.audit, merchants: P.merchants, backupDir: path.join(blocker, 'backups'), logger: P.app.log, sweepMs: null });
  await assert.rejects(broken.deleteShop(E.m.id, { code: E.m.code, reason: 'cannot back up' }, su));
  assert.ok(Object.values(await counts(E.m.id)).every((n) => n > 0), 'every row still there');
  assert.ok(await P.merchants.getRow(E.m.id));
});

test('two deletes at once: one deletes, the other finds no shop, one backup', async (t) => {
  if (!dbOk) return t.skip();
  const F = await shopWithData('Shop F', 'shop-f');
  const body = { code: F.m.code, reason: 'double click' };
  const [r1, r2] = await Promise.all([root.send('POST', `/merchants/${F.m.id}/delete`, body), root.send('POST', `/merchants/${F.m.id}/delete`, body)]);
  assert.deepEqual([r1.statusCode, r2.statusCode].sort(), [200, 404], `${r1.body} ${r2.body}`);
  assert.equal(fs.readdirSync(P.backupDir).filter((f) => f.includes(`-shop-${F.m.id}-`)).length, 1);
});

test('batches of 2 still delete and back up everything', async (t) => {
  if (!dbOk) return t.skip();
  const G = await shopWithData('Shop G', 'shop-g', { payments: 5 });
  const { ShopAdmin } = await import('../src/shop-admin.js');
  const small = new ShopAdmin({ pool: P.pool, tables: P.tables, audit: P.audit, merchants: P.merchants, backupDir: P.backupDir, logger: P.app.log, sweepMs: null, batch: 2 });
  const r = await small.deleteShop(G.m.id, { code: G.m.code, reason: 'batch test' }, su);
  assert.deepEqual(Object.values(await counts(G.m.id)), [0, 0, 0, 0, 0, 0, 0, 0]);
  const backup = JSON.parse(fs.readFileSync(path.join(P.backupDir, r.backup), 'utf8'));
  assert.equal(backup.tables.transactions.length, 5);
});

test('backups are listed and downloaded by the superadmin only; other names are refused', async (t) => {
  if (!dbOk) return t.skip();
  const list = (await root.get('/backups')).json().data;
  assert.ok(list.some((b) => b.name === deleted.backup && b.kind === 'shop' && b.size > 0));
  assert.ok(list.some((b) => b.kind === 'move'), 'the account move backups too');
  const dl = await root.get(`/backups/${deleted.backup}`);
  assert.equal(dl.statusCode, 200);
  assert.match(dl.headers['content-disposition'], /attachment/);
  assert.equal(JSON.parse(dl.body).merchant.id, D.m.id);
  for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'x.json', `${deleted.backup}.bak`]) assert.equal((await root.get(`/backups/${bad}`)).statusCode, 404, bad);
  const [row] = await P.audit.list({ action: 'backup.download' });
  assert.equal(row?.target, deleted.backup);
});

// ---------- fixes from the final review ----------

test('a payment stored while the shop is being deleted is not deleted with it; the sweep makes it money of no shop', async (t) => {
  if (!dbOk) return t.skip();
  const H = await shopWithData('Shop H', 'shop-h');
  const conn = await P.pool.getConnection();
  const late = newTrx();
  let result;
  let stored;
  let oddRow;
  try {
    // the delete reads the accounts table last: holding the shop's account row stops it there, after the payments
    await conn.beginTransaction();
    await conn.query(`SELECT id FROM ${P.tables.accounts} WHERE id = ? FOR UPDATE`, [H.acct.id]);
    const deleting = P.shopAdmin.deleteShop(H.m.id, { code: H.m.code, reason: 'late payment test' }, su).then((r) => r, (err) => err);
    // the backup file says how far the delete got: past the payments and messages, waiting for the account row
    for (let i = 0; ; i++) {
      const f = fs.existsSync(P.backupDir) && fs.readdirSync(P.backupDir).find((n) => n.includes(`-shop-${H.m.id}-`));
      if (f && fs.readFileSync(path.join(P.backupDir, f), 'utf8').includes('"accounts":[')) break;
      if (i > 400) throw new Error('the delete never reached the accounts');
      await later(50);
    }
    // an unreadable message from the bank's bot in the group: stored at once (nothing to wait for)
    oddRow = await P.pipeline.submit({
      text: 'another odd text from the bank', receivedAt: new Date(), source: 'telegram_bot', tgChatId: H.acct.chatId, tgMessageId: 9401,
      merchantId: H.m.id, accountId: H.acct.id, bank: 'ABA',
    });
    // then a payment: its row is written, its fee waits for the shop row the delete holds
    const storing = P.pipeline.submit({
      text: abaText({ amount: '9.00', trx: late, shop: 'SHOP-H SHOP' }), receivedAt: new Date(), source: 'telegram_bot', tgChatId: H.acct.chatId,
      tgMessageId: 9400, merchantId: H.m.id, accountId: H.acct.id, expectedName: 'SHOP-H SHOP', bank: 'ABA', expectedBank: 'ABA',
    }).then((r) => r, (err) => err);
    await later(600);
    await conn.commit();
    result = await deleting;
    stored = await storing;
  } finally {
    conn.release();
  }
  assert.ok(!(result instanceof Error), result?.message);
  assert.ok(!(stored instanceof Error), `the payment was stored: ${stored?.message}`);
  assert.equal(await P.merchants.getRow(H.m.id), null, 'the shop is gone');
  assert.equal((await txRow(late)).merchant_id, H.m.id, 'not in the backup, so not deleted');
  assert.equal(oddRow.status, 'unparsed');
  const oddNow = () => one(`SELECT merchant_id FROM ${P.tables.unparsed} WHERE tg_chat_id = ? AND tg_message_id = 9401`, [H.acct.chatId]);
  assert.equal((await oddNow()).merchant_id, H.m.id, 'not in the backup, so not deleted');
  assert.equal(await P.shopAdmin.sweepDeleted(H.m.id), 1);
  assert.deepEqual(await txRow(late), { merchant_id: null, account_id: null, fee: null });
  assert.equal((await oddNow()).merchant_id, null);
});

test('an account move waits for a delete of its target shop, then refuses', async (t) => {
  if (!dbOk) return t.skip();
  const W = await P.account(A.m.id, makeKhqr('125101107900054', 'W SHOP'), { label: 'W' });
  const T = await P.merchant('Shop T', 'shop-t');
  const conn = await P.pool.getConnection();
  let outcome;
  try {
    // what deleteShop holds on the shop it deletes
    await conn.beginTransaction();
    await conn.query(`SELECT id FROM ${P.tables.merchants} WHERE id = ? FOR UPDATE`, [T.id]);
    const moving = P.shopAdmin.moveAccount(W.id, T.id, { reason: 'race with a delete' }, su).then(() => 'moved', (err) => err.statusCode);
    await later(400);
    await conn.query(`DELETE FROM ${P.tables.users} WHERE merchant_id = ?`, [T.id]);
    await conn.query(`DELETE FROM ${P.tables.merchants} WHERE id = ?`, [T.id]);
    await conn.commit();
    outcome = await moving;
  } finally {
    conn.release();
  }
  assert.equal(outcome, 404);
  assert.equal((await one(`SELECT merchant_id FROM ${P.tables.accounts} WHERE id = ?`, [W.id])).merchant_id, A.m.id, 'never given to a shop that is gone');
});
