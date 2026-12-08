// Payment requests + automatic matching for many merchants, against the MariaDB in .env (throw-away tables).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr, later } = await import('./helpers/platform.js');
const { decodeKhqr } = await import('../src/khqr.js');
const { signWebhook } = await import('../src/webhook.js');

const hooks = [];
let P;
let dbOk = true;
let A; // merchant A + its account
let B; // merchant B + its account (same shop name, different ABA account)
let actor;

before(async () => {
  try {
    P = await startPlatform(`zzti_${process.pid}_`, {
      fetchImpl: async (url, init) => {
        const event = JSON.parse(init.body);
        const fail = event.data?.order_ref === 'hooked' && !hooks.some((h) => h.event.id === event.id); // first try fails
        hooks.push({ url, init, event });
        return { ok: !fail, status: fail ? 500 : 200 };
      },
    });
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  actor = await P.ensureSuperadmin();
  const ma = await P.merchant('Shop A', 'shop-a');
  const mb = await P.merchant('Shop B', 'shop-b');
  A = { m: ma, acct: await P.account(ma.id, SHOP_QR_USD) };
  B = { m: mb, acct: await P.account(mb.id, makeKhqr('125101107900001', 'BOU BIBI')) };
});

after(async () => {
  if (dbOk) await P.close();
});

const create = (who, input) => P.intents.create({ merchantId: who.m.id, account: who.acct, input, createdVia: 'test' }).then((r) => r.intent);
const rowOf = async (trx) => (await P.pool.query(`SELECT * FROM ${P.tables.tx} WHERE trx_id = ?`, [trx]))[0];
const statusOf = async (who, orderRef) => (await P.intents.getByOrderRef(who.m.id, orderRef)).status;

test('orders with the same total get different amounts and a KHQR locked to that amount and account', async (t) => {
  if (!dbOk) return t.skip();
  const list = [];
  for (const n of [1, 2, 3]) list.push(await create(A, { order_ref: `same-${n}`, amount: '1.20', currency: 'USD' }));
  assert.deepEqual(list.map((i) => i.pay_amount), ['1.19', '1.18', '1.17']);
  for (const i of list) {
    const qr = decodeKhqr(i.qr_string);
    assert.equal(qr.amount, i.pay_amount);
    assert.equal(qr.merchantId ?? qr.accountId, A.acct.khqr_identity);
    assert.match(i.pay_url, /^http:\/\/pay\.test\/pay\/[A-Za-z0-9_-]{22}$/);
  }
});

test('two merchants may use the same order ref and amount: each payment only pays the order of its own account', async (t) => {
  if (!dbOk) return t.skip();
  const a = await create(A, { order_ref: 'ORDER-1', amount: '7.00' });
  const b = await create(B, { order_ref: 'ORDER-1', amount: '7.00' });
  assert.equal(a.pay_amount, b.pay_amount, 'separate accounts: amounts are unique per account, not globally');
  assert.notEqual(a.id, b.id);

  await P.notify(A.acct.chatId, { amount: a.pay_amount });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'ORDER-1'), 'paid');
  assert.equal(await statusOf(B, 'ORDER-1'), 'pending', "A's payment must never pay B's order");

  await P.notify(B.acct.chatId, { amount: b.pay_amount });
  await P.intents.runOnce();
  assert.equal(await statusOf(B, 'ORDER-1'), 'paid');
});

test('a notification whose shop name does not match the account QR is flagged and never matched', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'mismatch-1', amount: '3.00' });
  const { trx } = await P.notify(A.acct.chatId, { amount: i.pay_amount, shop: 'SOMEONE ELSE' });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'mismatch-1'), 'pending');
  assert.equal((await rowOf(trx)).review_flag, 'merchant_mismatch');
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === trx && r.reason === 'merchant_mismatch'));
  // platform staff can still link it after checking
  const linked = await P.intents.manualMatch(A.m.id, 'mismatch-1', trx);
  assert.equal(linked.status, 'paid');
  assert.equal(linked.matched_by, 'manual');
});

test('a payment in a group that is not linked yet is "unrouted"; linking the group attaches it to that account', async (t) => {
  if (!dbOk) return t.skip();
  const chatId = '-1009990001112';
  const { trx } = await P.notify(chatId, { amount: '4.44' });
  let row = await rowOf(trx);
  assert.equal(row.merchant_id, null);
  await P.intents.runOnce();
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === trx && r.reason === 'unrouted'));

  const acct = await P.merchants.createAccount(B.m.id, { label: 'Second', khqr: makeKhqr('125101107900002', 'BOU BIBI') }, actor);
  const { code } = await P.merchants.createPairingCode(acct.id, B.m.id, actor);
  await P.merchants.pairChat(code, { chatId, title: 'B second' });
  row = await rowOf(trx);
  assert.deepEqual([row.merchant_id, row.account_id], [B.m.id, acct.id]);
  // the same group cannot be linked to a second account (no cross-account mix-ups)
  const other = await P.merchants.createAccount(A.m.id, { label: 'A2', khqr: makeKhqr('125101107900003', 'BOU BIBI') }, actor);
  const second = await P.merchants.createPairingCode(other.id, A.m.id, actor);
  await assert.rejects(P.merchants.pairChat(second.code, { chatId, title: 'again' }), (err) => err.code === 'chat_in_use');
  // and one ABA account (QR) belongs to one merchant only
  await assert.rejects(P.merchants.createAccount(B.m.id, { label: 'dup', khqr: SHOP_QR_USD }, actor), (err) => err.code === 'account_exists');
});

test('a payment made before the order existed is not linked', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await P.notify(A.acct.chatId, { amount: '5.49', receivedAt: new Date(Date.now() - 60_000) });
  await create(A, { order_ref: 'late-order', amount: '5.50' });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'late-order'), 'pending');
  assert.equal((await rowOf(trx)).intent_id, null);
});

test('wrong amount is not linked but reported; staff can link it by hand with force', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'full-price', amount: '9.00' });
  const { trx } = await P.notify(A.acct.chatId, { amount: '9.00' }); // customer typed the round price
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'full-price'), 'pending');
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === trx && r.reason === 'paid_full_price' && r.intent.order_ref === 'full-price'));
  const odd = await P.notify(A.acct.chatId, { amount: '8.50' });
  await assert.rejects(P.intents.manualMatch(A.m.id, 'full-price', odd.trx), (err) => err.code === 'amount_mismatch');
  const linked = await P.intents.manualMatch(A.m.id, 'full-price', trx);
  assert.equal(linked.status, 'paid');
  assert.equal(i.order_ref, linked.order_ref);
  // payments of another ABA account can never be linked, not even by hand
  const foreign = await P.notify(B.acct.chatId, { amount: '2.22' });
  await create(A, { order_ref: 'foreign', amount: '2.23' });
  // another shop's payment answers exactly like an unknown Trx: no way to probe what other shops received
  await assert.rejects(P.intents.manualMatch(A.m.id, 'foreign', foreign.trx, { force: true }),
    (err) => err.statusCode === 404 && err.code === 'transaction_not_found');
});

test('a payment more than 30 minutes after its QR expired is not linked and is reported', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'expired-1', amount: '6.00' });
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 50 MINUTE, expires_at = NOW(3) - INTERVAL 40 MINUTE WHERE public_id = ?`, [i.id]);
  await P.intents.runOnce();
  const { trx } = await P.notify(A.acct.chatId, { amount: i.pay_amount });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'expired-1'), 'expired');
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === trx && r.reason === 'late_payment'));
});

test('a payment soon after its QR expired pays that order, when no other order had that amount meanwhile', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'late-ok', amount: '6.10' });
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 20 MINUTE, expires_at = NOW(3) - INTERVAL 10 MINUTE WHERE public_id = ?`, [i.id]);
  await P.intents.runOnce(); // expired, its amount given back
  const { trx } = await P.notify(A.acct.chatId, { amount: i.pay_amount });
  await P.intents.runOnce();
  const after = await P.intents.getByPublicId(A.m.id, i.id);
  assert.deepEqual([after.status, after.trx_id, after.matched_by], ['paid', trx, 'late']);
  const [row] = await P.pool.query(`SELECT webhook_event, webhook_status FROM ${P.tables.intents} WHERE public_id = ?`, [i.id]);
  assert.equal(row.webhook_event, 'payment.paid');
  assert.ok(!P.reviews.some((r) => r.transaction.trx_id === trx), 'nothing left to review');
});

test('a late payment is left for review when another order had the same amount meanwhile, or the order was cancelled', async (t) => {
  if (!dbOk) return t.skip();
  const first = await create(A, { order_ref: 'late-a', amount: '6.20' });
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 25 MINUTE, expires_at = NOW(3) - INTERVAL 15 MINUTE WHERE public_id = ?`, [first.id]);
  await P.intents.runOnce(); // its amount is free again...
  const second = await create(A, { order_ref: 'late-b', amount: '6.20' }); // ...and goes to this order
  assert.equal(second.pay_amount, first.pay_amount);
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 14 MINUTE, expires_at = NOW(3) - INTERVAL 4 MINUTE WHERE public_id = ?`, [second.id]);
  await P.intents.runOnce();
  const { trx } = await P.notify(A.acct.chatId, { amount: first.pay_amount });
  await P.intents.runOnce();
  assert.deepEqual([await statusOf(A, 'late-a'), await statusOf(A, 'late-b')], ['expired', 'expired'], 'two orders could own it: no guess');
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === trx && r.reason === 'late_payment'));

  const gone = await create(A, { order_ref: 'late-cancelled', amount: '6.30' });
  await P.intents.cancel(A.m.id, 'late-cancelled');
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 20 MINUTE, expires_at = NOW(3) - INTERVAL 10 MINUTE WHERE public_id = ?`, [gone.id]);
  await P.intents.runOnce();
  await P.notify(A.acct.chatId, { amount: gone.pay_amount });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'late-cancelled'), 'cancelled', 'a cancelled order stays cancelled');
});

test('a payment with no order near it is told to the shop, not to the platform chat (unless ALERT_ALL_UNMATCHED)', async (t) => {
  if (!dbOk) return t.skip();
  const { trx } = await P.notify(A.acct.chatId, { amount: '777.77' });
  await P.intents.runOnce();
  const r = P.reviews.find((x) => x.transaction.trx_id === trx);
  assert.ok(r, 'the review hook hears about it');
  assert.deepEqual([r.reason, r.intent, r.platform], ['no_order', null, false]);
});

test('paying an already paid order twice: the second payment stays unlinked and is reported', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'twice', amount: '11.00' });
  const first = await P.notify(A.acct.chatId, { amount: i.pay_amount });
  await P.intents.runOnce();
  const second = await P.notify(A.acct.chatId, { amount: i.pay_amount });
  await P.intents.runOnce();
  assert.equal((await rowOf(first.trx)).claimed_ref, 'twice');
  assert.equal((await rowOf(second.trx)).intent_id, null);
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === second.trx && r.reason === 'double_payment'));
});

test('when all unique amounts are taken: 503; a cancelled QR keeps its amount until it can no longer be paid', async (t) => {
  if (!dbOk) return t.skip();
  for (let n = 0; n < 10; n++) await create(A, { order_ref: `full-${n}`, amount: '20.00' });
  await assert.rejects(create(A, { order_ref: 'full-10', amount: '20.00' }), (err) => err.statusCode === 503 && err.code === 'no_free_amount');
  // another account of the same platform is unaffected
  assert.equal((await create(B, { order_ref: 'full-other', amount: '20.00' })).pay_amount, '19.99');
  const cancelled = await P.intents.cancel(A.m.id, 'full-3');
  assert.equal(cancelled.status, 'cancelled');
  // the customer may still pay the cancelled QR, so its amount is not given to another order yet...
  await assert.rejects(create(A, { order_ref: 'full-10', amount: '20.00' }), (err) => err.code === 'no_free_amount');
  // ...a payment for it is reported, never matched
  const late = await P.notify(A.acct.chatId, { amount: cancelled.pay_amount });
  await P.intents.runOnce();
  assert.equal((await rowOf(late.trx)).intent_id, null);
  assert.ok(P.reviews.some((r) => r.transaction.trx_id === late.trx && r.reason === 'late_payment'));
  // once the QR has expired (+ grace) the amount is free again
  await P.pool.query(`UPDATE ${P.tables.intents} SET expires_at = NOW(3) - INTERVAL 10 MINUTE WHERE merchant_id = ? AND order_ref = 'full-3'`, [A.m.id]);
  await P.intents.expireStale();
  assert.equal((await create(A, { order_ref: 'full-10', amount: '20.00' })).pay_amount, cancelled.pay_amount);
});

test('order_ref is optional: the server assigns a time-ordered UUIDv7', async (t) => {
  if (!dbOk) return t.skip();
  const a = await create(A, { amount: '2.50' });
  const b = await create(A, { amount: '2.50' });
  const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(a.order_ref, UUID7);
  assert.match(b.order_ref, UUID7);
  assert.notEqual(a.order_ref, b.order_ref);
  assert.ok(Math.abs(parseInt(a.order_ref.replace(/-/g, '').slice(0, 12), 16) - Date.now()) < 60_000, 'starts with the creation time');
  assert.notEqual(a.pay_amount, b.pay_amount);
});

test('an order cannot change its amount while its QR can still be paid; re-creating it keeps the same amount', async (t) => {
  if (!dbOk) return t.skip();
  const first = await create(A, { order_ref: 'keep-1', amount: '15.00' });
  await assert.rejects(create(A, { order_ref: 'keep-1', amount: '16.00' }), (err) => err.statusCode === 409 && err.code === 'order_ref_in_use');
  // cancelled, then the same order again: same amount, new QR, pending again
  await P.intents.cancel(A.m.id, 'keep-1');
  const again = await create(A, { order_ref: 'keep-1', amount: '15.00' });
  assert.equal(again.status, 'pending');
  assert.equal(again.pay_amount, first.pay_amount);
  assert.notEqual(again.qr_string, first.qr_string);
  // a payment made with the first QR still pays this order (the amount never left it)
  await P.notify(A.acct.chatId, { amount: first.pay_amount });
  await P.intents.runOnce();
  assert.equal(await statusOf(A, 'keep-1'), 'paid');
  // a paid order is returned as it is
  const paid = await create(A, { order_ref: 'keep-1', amount: '99.00' });
  assert.equal(paid.status, 'paid');
});

test('30 simultaneous orders with the same total never share an amount, while the expiry job runs (no deadlocks)', async (t) => {
  if (!dbOk) return t.skip();
  let stop = false;
  const expirer = (async () => {
    while (!stop) await P.intents.expireStale();
  })();
  const made = await Promise.all(Array.from({ length: 30 }, (_, n) => create(B, { order_ref: `par-${n}`, amount: '30.00' })
    .catch((err) => (err.code === 'no_free_amount' ? null : Promise.reject(err)))));
  stop = true;
  await expirer;
  const amounts = made.filter(Boolean).map((i) => i.pay_amount);
  assert.equal(amounts.length, 10, 'exactly the 10 unique amounts are handed out');
  assert.equal(new Set(amounts).size, amounts.length);
});

test('burst: 40 orders paid at the same moment are all linked in one run', async (t) => {
  if (!dbOk) return t.skip();
  const orders = [];
  for (let n = 0; n < 40; n++) {
    orders.push(await create(A, { order_ref: `burst-${n}`, amount: `${40 + n}.00` }));
  }
  await Promise.all(orders.map((i) => P.notify(A.acct.chatId, { amount: i.pay_amount })));
  const linked = await P.intents.matchPending();
  assert.equal(linked.length, 40);
  const statuses = await Promise.all(orders.map((i) => statusOf(A, i.order_ref)));
  assert.ok(statuses.every((s) => s === 'paid'));
});

test('the customer can get a new QR after expiry from the payment page (same order, new amount)', async (t) => {
  if (!dbOk) return t.skip();
  const i = await create(A, { order_ref: 'renew-1', amount: '12.00' });
  await P.pool.query(`UPDATE ${P.tables.intents} SET created_at = NOW(3) - INTERVAL 11 MINUTE, expires_at = NOW(3) - INTERVAL 1 MINUTE WHERE public_id = ?`, [i.id]);
  const view = await P.intents.renewPublic(i.id);
  assert.equal(view.status, 'pending');
  assert.equal(view.merchant, 'BOU BIBI');
  assert.equal(Object.hasOwn(view, 'merchant_id'), false);
  await assert.rejects(P.intents.renewPublic(i.id), (err) => err.code === 'not_expired');
});

test('webhook: each merchant gets its own signed events; failures are retried; no URL = nothing sent', async (t) => {
  if (!dbOk) return t.skip();
  const until = async (cond, ms = 8000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error('condition not met in time');
      await later(50);
    }
  };
  const attempts = (ref) => hooks.filter((h) => h.event.data?.order_ref === ref);
  await P.merchants.setWebhook(A.m.id, 'https://a.example/hook', actor);
  const secretA = await P.merchants.rotateWebhookSecret(A.m.id, actor);
  const i = await create(A, { order_ref: 'hooked', amount: '13.00' });
  const j = await create(B, { order_ref: 'not-hooked', amount: '13.00' });
  await P.notify(A.acct.chatId, { amount: i.pay_amount });
  await P.notify(B.acct.chatId, { amount: j.pay_amount });
  await P.intents.runOnce(); // paid -> the dispatcher is kicked
  await until(() => attempts('hooked').length >= 1);
  // wait until the failed first try is recorded (retry scheduled), then make the retry due now
  await until(async () => (await P.pool.query(`SELECT webhook_attempts n FROM ${P.tables.intents} WHERE order_ref = 'hooked'`))[0].n >= 1);
  await P.pool.query(`UPDATE ${P.tables.intents} SET webhook_next_at = NOW(3) WHERE order_ref = 'hooked'`);
  P.webhook.kick();
  await until(() => attempts('hooked').length >= 2);
  const { init, event } = attempts('hooked')[1];
  const ts = init.headers['x-webhook-timestamp'];
  assert.equal(init.headers['x-webhook-signature'], signWebhook(secretA, ts, init.body));
  assert.equal(init.headers['x-webhook-id'], event.id);
  assert.equal(event.type, 'payment.paid');
  assert.equal(event.data.transaction.amount, i.pay_amount);
  assert.equal(Object.hasOwn(event.data, 'merchant_id'), false);
  await until(async () => (await P.pool.query(`SELECT webhook_status s FROM ${P.tables.intents} WHERE order_ref = 'hooked'`))[0].s === 'sent');
  assert.equal(attempts('not-hooked').length, 0, 'merchant B has no webhook');
  const [row] = await P.pool.query(`SELECT webhook_status FROM ${P.tables.intents} WHERE order_ref = 'not-hooked'`);
  assert.equal(row.webhook_status, null);
  P.webhook.kick();
  await later(300);
  assert.equal(attempts('hooked').length, 2, 'a delivered event is not sent again');
});

// ---------- QR replaced while payment requests are being made ----------

test('a payment request built from a QR that was just replaced gets the current QR', async (t) => {
  if (!dbOk) return t.skip();
  const root = await P.ensureSuperadmin();
  const m = await P.merchant('Shop Q', 'shop-q');
  const acct = await P.account(m.id, makeKhqr('125101107900077', 'OLD Q'));
  const stale = await P.merchants.accountRow(acct.id, m.id);
  await P.merchants.updateAccount(acct.id, m.id, { khqr: makeKhqr('125101107900077', 'NEW Q') }, root);
  const { intent } = await P.intents.create({ merchantId: m.id, account: stale, input: { order_ref: 'q-1', amount: '1.00', currency: 'USD' } });
  assert.match(intent.qr_string, /NEW Q/);
  // the same when an old order gets a fresh QR
  await P.pool.query(`UPDATE ${P.tables.intents} SET status = 'expired', pending_slot = NULL WHERE merchant_id = ? AND order_ref = 'q-1'`, [m.id]);
  const stale2 = await P.merchants.accountRow(acct.id, m.id);
  await P.merchants.updateAccount(acct.id, m.id, { khqr: makeKhqr('125101107900077', 'NEWER Q') }, root);
  const again = await P.intents.create({ merchantId: m.id, account: stale2, input: { order_ref: 'q-1', amount: '1.00', currency: 'USD' } });
  assert.equal(again.intent.status, 'pending');
  assert.match(again.intent.qr_string, /NEWER Q/);
});

test('a payment request made during a QR replacement stops the replacement', async (t) => {
  if (!dbOk) return t.skip();
  const root = await P.ensureSuperadmin();
  const m = await P.merchant('Shop R', 'shop-r');
  const acct = await P.account(m.id, makeKhqr('125101107900088', 'OLD R'));
  const row = await P.merchants.accountRow(acct.id, m.id);
  const real = P.merchants.pool;
  let injected = false;
  P.merchants.pool = {
    // a customer's payment request lands right before the new QR is written
    query: async (sql, params) => {
      if (!injected && /SET khqr_template/.test(sql)) {
        injected = true;
        await P.intents.create({ merchantId: m.id, account: row, input: { order_ref: 'r-1', amount: '1.00', currency: 'USD' } });
      }
      return real.query(sql, params);
    },
    getConnection: () => real.getConnection(),
  };
  try {
    await assert.rejects(P.merchants.updateAccount(acct.id, m.id, { khqr: makeKhqr('125101107900088', 'NEW R') }, root),
      (err) => err.code === 'pending_payments');
  } finally {
    P.merchants.pool = real;
  }
  assert.ok(injected);
  assert.equal((await P.merchants.accountRow(acct.id, m.id)).khqr_name, 'OLD R', 'the QR stays as it was');
});
