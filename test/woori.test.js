// Woori Bank accounts end to end: the bank comes from the QR, alerts are routed and flagged by bank, money moves only
// within one bank. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, makeKhqr, WOORI_QR, khqr29, later } = await import('./helpers/platform.js');
const { bankLogoPath } = await import('../src/bank-logos.js');

let P;
const hooks = []; // webhook events the shop received
let dbOk = true;
let actor;
let S; // one shop with an ABA account and a Woori account, both printed "TEST SHOP"

before(async () => {
  try {
    P = await startPlatform(`zztw_${process.pid}_`, {
      fetchImpl: async (url, init) => {
        hooks.push(JSON.parse(init.body));
        return { ok: true, status: 200 };
      },
    });
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  actor = await P.ensureSuperadmin();
  const m = await P.merchant('Woori Shop', 'woori-shop');
  S = {
    m,
    aba: await P.account(m.id, makeKhqr('125101107900031', 'TEST SHOP'), { label: 'ABA' }),
    woori: await P.account(m.id, WOORI_QR, { label: 'Woori' }),
  };
});

after(async () => {
  if (dbOk) await P.close();
});

const wooriQr = (name = 'TEST SHOP', account = '11112222') => khqr29({ bakong: 'wbkhkhppxxx@wbkh', account, name, usd: account === '11112222' ? '11113333' : null });

test('the helper lays a QR out like Woori\'s', () => {
  assert.equal(wooriQr(), WOORI_QR);
});

test('a Woori QR makes a Woori account; banks we cannot read are refused', async (t) => {
  if (!dbOk) return t.skip();
  const pub = (await P.merchants.listAccounts(S.m.id)).find((a) => a.id === S.woori.id);
  assert.deepEqual([pub.bank, pub.khqr_identity, pub.khqr_name], ['WOORI', '11112222', 'TEST SHOP']);
  assert.equal((await P.merchants.listAccounts(S.m.id)).find((a) => a.id === S.aba.id).bank, 'ABA');
  const other = khqr29({ bakong: 'shopxxxx@acld', account: '12345678', name: 'X', acquirer: 'ACL' });
  await assert.rejects(P.merchants.createAccount(S.m.id, { label: 'Other bank', khqr: other }, actor),
    (err) => err.statusCode === 400 && err.message === 'ธนาคารนี้ยังไม่รองรับ (รองรับ ABA และ Woori)');
  const renamed = await P.merchants.updateAccount(S.woori.id, S.m.id, { khqr: wooriQr('TEST SHOP 2') }, actor);
  assert.deepEqual([renamed.bank, renamed.khqr_name], ['WOORI', 'TEST SHOP 2']);
  await P.merchants.updateAccount(S.woori.id, S.m.id, { khqr: WOORI_QR }, actor); // back to the real name
});

test('the bot learns the account bank and numbers', async (t) => {
  if (!dbOk) return t.skip();
  const w = await P.merchants.resolveChat(S.woori.chatId);
  assert.equal(w.bank, 'WOORI');
  assert.deepEqual(w.accountNumbers, ['11112222', '11113333']);
  assert.equal((await P.merchants.resolveChat(S.aba.chatId)).bank, 'ABA');
});

test('a Woori payment in its own group pays the order of that account', async (t) => {
  if (!dbOk) return t.skip();
  const account = await P.merchants.accountForPayment(S.m.id, S.woori.id);
  const { intent } = await P.intents.create({ merchantId: S.m.id, account, input: { amount: '10.00', currency: 'USD' } });
  assert.equal(intent.account_id, S.woori.id);
  const n = await P.notify(S.woori.chatId, { bank: 'WOORI', amount: intent.pay_amount });
  assert.equal(n.status, 'inserted');
  assert.equal(n.reviewFlag, null);
  await P.intents.runOnce();
  const after = await P.intents.getByPublicId(S.m.id, intent.id);
  assert.deepEqual([after.status, after.trx_id], ['paid', n.trx]);
  const [row] = await P.pool.query(`SELECT bank, account_id FROM ${P.tables.tx} WHERE trx_id = ?`, [n.trx]);
  assert.deepEqual([row.bank, row.account_id], ['WOORI', S.woori.id]);
});

test('another bank\'s alert is flagged and never matched; linking a group claims only its bank', async (t) => {
  if (!dbOk) return t.skip();
  const account = await P.merchants.accountForPayment(S.m.id, S.aba.id);
  const { intent } = await P.intents.create({ merchantId: S.m.id, account, input: { amount: '3.00', currency: 'USD' } });
  const flagged = await P.notify(S.aba.chatId, { bank: 'WOORI', amount: intent.pay_amount });
  assert.equal(flagged.reviewFlag, 'bank_mismatch');
  await P.intents.runOnce();
  assert.equal((await P.intents.getByPublicId(S.m.id, intent.id)).status, 'pending');

  const chat = '-1009990001234'; // not linked yet: one ABA and one Woori alert wait there
  const abaRow = await P.notify(chat, { amount: '1.11' });
  const wooriRow = await P.notify(chat, { bank: 'WOORI', amount: '2.22' });
  const extra = await P.merchants.createAccount(S.m.id, { label: 'Woori 2', khqr: wooriQr('TEST SHOP', '11119999') }, actor);
  const { code } = await P.merchants.createPairingCode(extra.id, S.m.id, actor);
  await P.merchants.pairChat(code, { chatId: chat, title: 'Woori 2' });
  const rows = await P.pool.query(`SELECT trx_id, account_id FROM ${P.tables.tx} WHERE trx_id IN (?, ?)`, [abaRow.trx, wooriRow.trx]);
  const accountOf = Object.fromEntries(rows.map((r) => [r.trx_id, r.account_id]));
  assert.equal(accountOf[wooriRow.trx], extra.id);
  assert.equal(accountOf[abaRow.trx], null);
});

test('money moves only to an account of the same bank', async (t) => {
  if (!dbOk) return t.skip();
  const w = await P.notify('-1009990005678', { bank: 'WOORI', amount: '4.44' }); // a Woori payment in an unlinked group
  await assert.rejects(P.txAdmin.move(w.trx, { merchantId: S.m.id, accountId: S.aba.id }), (err) => err.code === 'wrong_bank');
  const moved = await P.txAdmin.move(w.trx, { merchantId: S.m.id, accountId: S.woori.id });
  assert.equal(moved.after.account_id, S.woori.id);
});

test('the shop picks the Woori account by id; payment data and the webhook carry the bank', async (t) => {
  if (!dbOk) return t.skip();
  const key = await P.key(S.m.id);
  const listed = (await P.call(key, 'GET', '/v1/accounts')).json().data;
  assert.deepEqual(listed.filter((a) => [S.aba.id, S.woori.id].includes(a.id)).map((a) => [a.id, a.bank]), [[S.aba.id, 'ABA'], [S.woori.id, 'WOORI']]);
  await P.merchants.setWebhook(S.m.id, 'https://woori.example/hook', actor);
  await P.merchants.rotateWebhookSecret(S.m.id, actor);
  const res = await P.call(key, 'POST', '/v1/payments', { order_ref: 'W-1', amount: '7.00', account_id: S.woori.id },
    { headers: { 'idempotency-key': `idem-w-${Date.now()}` } });
  assert.equal(res.statusCode, 201, res.body);
  const p = res.json().data;
  assert.deepEqual([p.account_id, p.bank], [S.woori.id, 'WOORI']);
  assert.ok(p.qr_string.includes('wbkhkhppxxx@wbkh'));
  await P.notify(S.woori.chatId, { bank: 'WOORI', amount: p.pay_amount });
  await P.intents.runOnce();
  for (const end = Date.now() + 8000; !hooks.some((h) => h.data?.order_ref === 'W-1');) {
    if (Date.now() > end) throw new Error('no webhook for W-1');
    await later(50);
  }
  const event = hooks.find((h) => h.data?.order_ref === 'W-1');
  assert.equal(event.type, 'payment.paid');
  assert.deepEqual([event.data.bank, event.data.transaction.bank], ['WOORI', 'WOORI']);
});

test('staff cannot link another bank\'s payment to an order by hand', async (t) => {
  if (!dbOk) return t.skip();
  const account = await P.merchants.accountForPayment(S.m.id, S.aba.id);
  const { intent } = await P.intents.create({ merchantId: S.m.id, account, input: { amount: '6.00', currency: 'USD' } });
  const flagged = await P.notify(S.aba.chatId, { bank: 'WOORI', amount: intent.pay_amount }); // Woori bot in the ABA group
  assert.equal(flagged.reviewFlag, 'bank_mismatch');
  await assert.rejects(P.intents.manualMatch(S.m.id, intent.order_ref, flagged.trx, { force: true }), (err) => err.code === 'wrong_bank');
  assert.equal((await P.intents.getByPublicId(S.m.id, intent.id)).status, 'pending');
});

test('the received-payments CSV keeps its old columns in place and adds the bank last', async (t) => {
  if (!dbOk) return t.skip();
  await P.notify(S.aba.chatId, { amount: '2.34', shop: S.aba.khqr_name });
  const { text } = await P.reports.transactionsCsv({ merchantId: S.m.id });
  const [header, ...rows] = text.replace(/^\ufeff/, '').trim().split('\r\n');
  assert.equal(header, 'received at,Trx ID,APV,amount,currency,payer,payer account,method,account,order,flag,bank');
  assert.ok(rows.some((r) => r.endsWith(',WOORI')) && rows.some((r) => r.endsWith(',ABA')), rows.join('\n'));
});

test('a Woori QR can be replaced only by one with the same account numbers', async (t) => {
  if (!dbOk) return t.skip();
  const [khr, usd] = (await P.merchants.resolveChat(S.woori.chatId)).accountNumbers;
  const otherUsd = khqr29({ bakong: 'wbkhkhppxxx@wbkh', account: khr, name: S.woori.khqr_name, usd: String(Number(usd) + 1) });
  await assert.rejects(P.merchants.updateAccount(S.woori.id, S.m.id, { khqr: otherUsd }, actor), (err) => err.code === 'different_account');
});

test('logo links: /v1/accounts for shop websites, the payment page, the console', async (t) => {
  if (!dbOk) return t.skip();
  const key = await P.key(S.m.id);
  const listed = (await P.call(key, 'GET', '/v1/accounts')).json().data;
  assert.equal(listed.find((a) => a.id === S.woori.id).logo_url, `http://pay.test${bankLogoPath('WOORI')}`);
  assert.equal(listed.find((a) => a.id === S.aba.id).logo_url, `http://pay.test${bankLogoPath('ABA')}`);
  const account = await P.merchants.accountForPayment(S.m.id, S.woori.id);
  const { intent } = await P.intents.create({ merchantId: S.m.id, account, input: { amount: '4.00', currency: 'USD' } });
  const page = await P.app.inject({ method: 'GET', url: `/pay/${intent.id}` });
  assert.ok(page.body.includes(bankLogoPath('WOORI')), 'the payment page shows the Woori logo');
  const owner = await P.session(S.m.ownerUser.email, S.m.ownerTemp, { newPassword: 'Owner-password-123' });
  assert.deepEqual((await owner.get('/me')).json().features.bank_logos, { ABA: bankLogoPath('ABA'), WOORI: bankLogoPath('WOORI') });
});
