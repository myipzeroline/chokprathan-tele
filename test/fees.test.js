// Platform fees: a fixed fee per received payment, set per shop and currency by the superadmin only, locked on each
// payment when it reaches its shop; fee totals (received / matched / not matched) on dashboards, reports, the
// statement and the fee report — for the superadmin only, never for platform staff (even with every platform
// right) or shop users, logs included. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr, newTrx } = await import('./helpers/platform.js');
const { feeAmount } = await import('../src/merchants.js');
const { totpAt } = await import('../src/security.js');
const { config } = await import('../src/config.js');

let P;
let A;
let B;
let root;
let adm;
let owner;
let dbOk = true;
const tz = config.db.tzOffsetMinutes;
const TODAY = new Date(Date.now() + tz * 60_000).toISOString().slice(0, 10);
const idem = () => ({ 'idempotency-key': `idem-${Math.random().toString(36).slice(2)}-${Date.now()}` });
const lastSteps = new Map();
async function codeFor(secret) {
  const into = Date.now() % 30_000;
  if (into > 27_000) await new Promise((r) => setTimeout(r, 30_050 - into));
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max((lastSteps.get(secret) ?? 0) + 1, now - 1);
  lastSteps.set(secret, step);
  return totpAt(secret, step);
}
const get = async (s, url) => {
  const r = await s.get(url);
  assert.equal(r.statusCode, 200, `${url}: ${r.body}`);
  return r;
};
/** Any fee key in an answer: "fee", "fee_usd", "fee_sum", "received_fee", ... */
const FEE_KEY = /"(?:[a-z_]*_)?fee(?:_[a-z_]+)?"\s*:/;
const feeOfTrx = async (trx) => (await P.pool.query(`SELECT fee FROM ${P.tables.tx} WHERE trx_id = ?`, [trx]))[0].fee;
const setFees = (s, mid, usd, khr) => s.send('PUT', `/fees/merchants/${mid}`, { usd, khr });

before(async () => {
  try {
    P = await startPlatform(`zzfee_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'fee-a');
  const mb = await P.merchant('Shop B', 'fee-b');
  A = { m: ma, main: await P.account(ma.id, SHOP_QR_USD, { label: 'Main' }), key: await P.key(ma.id) };
  B = {
    m: mb,
    main: await P.account(mb.id, makeKhqr('125101107900044', 'SHOP B'), { label: 'B Main' }),
    second: await P.account(mb.id, makeKhqr('125101107900055', 'SHOP B'), { label: 'B Second' }),
  };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
  // platform staff with every platform right
  const st = (await root.send('POST', '/platform-users', { email: 'adm@fees.test', name: 'Adm', role: 'platform_admin' })).json();
  adm = await P.session('adm@fees.test', st.temporary_password, { newPassword: 'Staff-password-123' });
  const admSecret = (await adm.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await adm.send('POST', '/me/totp/enable', { code: await codeFor(admSecret) })).statusCode, 200);
  owner = await P.session(ma.ownerUser.email, ma.ownerTemp, { newPassword: 'Owner-password-123' });
  // before any fee is set: shop A's first payment carries none
  A.early = (await P.notify(A.main.chatId, { amount: '9.00' })).trx;
});

after(async () => {
  if (dbOk) await P.close();
});

// ---------- the fee amount ----------

test('a fee is cents for USD and whole riel for KHR, from 0 up to the cap', () => {
  assert.equal(feeAmount('0.1', 'USD'), '0.10');
  assert.equal(feeAmount(0.25, 'USD'), '0.25');
  assert.equal(feeAmount('0', 'USD'), '0.00');
  assert.equal(feeAmount('100', 'USD'), '100.00');
  assert.equal(feeAmount('400', 'KHR'), '400.00');
  assert.equal(feeAmount(' 400000 ', 'KHR'), '400000.00');
  for (const [v, cur] of [['-1', 'USD'], ['0.001', 'USD'], ['100.01', 'USD'], ['abc', 'USD'], ['', 'USD'], [null, 'USD'], [1e21, 'USD'],
    ['0.5', 'KHR'], ['400001', 'KHR'], ['1e3', 'KHR'], [Number.NaN, 'KHR']]) {
    assert.throws(() => feeAmount(v, cur), { statusCode: 400 }, `${v} ${cur}`);
  }
});

// ---------- setting fees ----------

test('only the superadmin sets a shop\'s fees; staff with every platform right and shop owners cannot', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await setFees(adm, A.m.id, '0.10', '400')).statusCode, 403);
  assert.equal((await setFees(owner, A.m.id, '0.10', '400')).statusCode, 403);
  for (const [usd, khr] of [['-1', '400'], ['0.001', '400'], ['101', '400'], ['0.10', '0.5'], ['0.10', '400001']]) {
    assert.equal((await setFees(root, A.m.id, usd, khr)).statusCode, 400, `${usd} / ${khr}`);
  }
  assert.equal((await root.send('PUT', `/fees/merchants/${A.m.id}`, { usd: '0.10' })).statusCode, 400, 'both currencies');
  assert.equal((await root.send('PUT', `/fees/merchants/${A.m.id}`, { usd: '0.10', khr: '400', merchant_id: B.m.id })).statusCode, 400);
  assert.equal((await setFees(root, 999_999, '0.10', '400')).statusCode, 404);
  const r = await setFees(root, A.m.id, '0.1', '400');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().data, { merchant_id: A.m.id, fee_usd: '0.10', fee_khr: '400.00' });
  assert.equal((await setFees(root, B.m.id, 0.05, 200)).statusCode, 200);

  // the shop list: fee settings for the superadmin only
  const mine = (await get(root, '/merchants')).json().data;
  assert.deepEqual(mine.filter((m) => [A.m.id, B.m.id].includes(m.id)).map((m) => [m.fee_usd, m.fee_khr]), [['0.10', '400.00'], ['0.05', '200.00']]);
  assert.doesNotMatch((await get(adm, '/merchants')).body, FEE_KEY);
});

// ---------- fees locked on payments ----------

test('each payment keeps the fee its shop had when it arrived', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal(await feeOfTrx(A.early), null, 'arrived before the shop had a fee');
  const usd = (await P.notify(A.main.chatId, { amount: '5.00' })).trx;
  const khr = (await P.notify(A.main.chatId, { amount: '25000', currency: 'KHR' })).trx;
  const small = (await P.notify(A.main.chatId, { amount: '0.05' })).trx;
  assert.deepEqual([await feeOfTrx(usd), await feeOfTrx(khr), await feeOfTrx(small)], ['0.10', '400.00', '0.10'], 'the full fee even below it');
  assert.equal((await setFees(root, A.m.id, '0.25', '500')).statusCode, 200);
  const later = (await P.notify(A.main.chatId, { amount: '6.00' })).trx;
  assert.deepEqual([await feeOfTrx(usd), await feeOfTrx(later)], ['0.10', '0.25'], 'a change applies to later payments only');
  A.usd = usd;
  A.later = later;
  // flagged payments (another shop's name in the notice) are charged too
  const flagged = (await P.notify(A.main.chatId, { amount: '3.00', shop: 'SOMEONE ELSE' })).trx;
  assert.equal(await feeOfTrx(flagged), '0.25');
});

test('money that reaches a shop later takes that shop\'s fee; a move inside the shop keeps it', async (t) => {
  if (!dbOk) return t.skip();
  // a group no account is linked to yet: no shop, no fee
  const loose = (await P.notify('-1009990001', { amount: '7.00' })).trx;
  assert.equal(await feeOfTrx(loose), null);
  const toA = await root.send('POST', `/transactions/${loose}/move`, { merchant_id: A.m.id, account_id: A.main.id, reason: 'belongs to A' });
  assert.equal(toA.statusCode, 200, toA.body);
  assert.equal(await feeOfTrx(loose), '0.25');
  assert.equal((await root.send('POST', `/transactions/${loose}/move`, { merchant_id: B.m.id, account_id: B.main.id, reason: 'actually B' })).statusCode, 200);
  assert.equal(await feeOfTrx(loose), '0.05');
  assert.equal((await setFees(root, B.m.id, '0.07', '300')).statusCode, 200);
  assert.equal((await root.send('POST', `/transactions/${loose}/move`, { merchant_id: B.m.id, account_id: B.second.id, reason: 'other account' })).statusCode, 200);
  assert.equal(await feeOfTrx(loose), '0.05', 'same shop: the fee stays');
  // the move audit seen by the shops carries no fee
  const moved = (await get(owner, `/m/${A.m.id}/logs/changes?action=transaction.moved`)).body;
  assert.doesNotMatch(moved, FEE_KEY);

  // payments in a group before it is linked join the shop with its fee
  const chatId = '-1009990002';
  const early = (await P.notify(chatId, { amount: '8.00' })).trx;
  const actor = await P.ensureSuperadmin();
  const acc = await P.merchants.createAccount(A.m.id, { label: 'Third', khqr: makeKhqr('125101107900066', 'BOU BIBI') }, actor);
  const { code } = await P.merchants.createPairingCode(acc.id, A.m.id, actor);
  await P.merchants.pairChat(code, { chatId, title: 'Third group' });
  assert.equal(await feeOfTrx(early), '0.25');
});

// ---------- reports ----------

test('the superadmin gets the fees of received, matched and not matched money; nobody else gets any fee', async (t) => {
  if (!dbOk) return t.skip();
  // one matched payment in shop A (fee 0.25 now)
  const r = await P.call(A.key, 'POST', '/v1/payments', { currency: 'USD', amount: '12.00', account_id: A.main.id }, { headers: idem() });
  assert.equal(r.statusCode, 201, r.body);
  await P.notify(A.main.chatId, { amount: r.json().data.pay_amount });
  await P.intents.runOnce();
  // shop A today in USD: 9.00 (no fee), 5.00 (0.10), 0.05 (0.10), 6.00 (0.25), 3.00 flagged (0.25), 7.00 moved away,
  // 8.00 via the group link (0.25), the paid request (0.25, matched)
  const daily = (await get(root, `/m/${A.m.id}/reports/daily?from=${TODAY}&to=${TODAY}&currency=USD`)).json();
  assert.deepEqual(daily.totals.received, { count: 7, total: daily.totals.received.total, fee: '1.20' });
  assert.equal(daily.totals.matched.fee, '0.25');
  assert.equal(daily.totals.unmatched.fee, '0.95');
  assert.equal(daily.rows.find((x) => x.name === 'Main').received.fee, '0.95');

  const monthly = (await get(root, `/m/${A.m.id}/reports/monthly?month=${TODAY.slice(0, 7)}&currency=USD`)).json();
  assert.equal(monthly.totals.received.fee, '1.20');
  assert.equal(monthly.days.find((x) => x.day === TODAY).matched.fee, '0.25');

  const dash = (await get(root, `/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`)).json();
  const usd = dash.money.find((m) => m.currency === 'USD');
  assert.deepEqual([usd.received.fee, usd.matched.fee, usd.unmatched.fee], ['1.20', '0.25', '0.95']);
  assert.equal(dash.money.find((m) => m.currency === 'KHR').received.fee, '400.00');

  const all = (await get(root, `/global/dashboard?from=${TODAY}&to=${TODAY}`)).json();
  assert.equal(all.money.find((m) => m.currency === 'USD').received.fee, '1.25', 'shop B: the moved 7.00 at 0.05');
  const global = (await get(root, `/global/reports/daily?from=${TODAY}&to=${TODAY}&currency=USD`)).json();
  assert.deepEqual(global.rows.map((x) => [x.name, x.received.fee]).sort(), [['Shop A', '1.20'], ['Shop B', '0.05']]);

  const stm = (await get(root, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD`)).json();
  assert.equal(stm.fee_sum, '1.20');
  assert.equal(stm.data.find((x) => x.trx_id === A.early).fee, null);
  assert.equal(stm.data.find((x) => x.trx_id === A.later).fee, '0.25');

  // CSVs: fee columns for the superadmin
  assert.match((await get(root, `/m/${A.m.id}/reports/daily.csv?from=${TODAY}&to=${TODAY}&currency=USD`)).body, /received amount,fees,matched/);
  assert.match((await get(root, `/global/reports/monthly.csv?month=${TODAY.slice(0, 7)}&currency=USD`)).body, /not matched fees/);
  assert.match((await get(root, `/m/${A.m.id}/reports/statement.csv?from=${TODAY}&to=${TODAY}&currency=USD`)).body, /amount,fee,running total before/);

  // platform staff with every platform right, and the shop's owner: no fee anywhere (the check does see the superadmin's)
  const q = `from=${TODAY}&to=${TODAY}&currency=USD`;
  for (const url of [`/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/global/reports/statement?${q}`, `/m/${A.m.id}/reports/monthly?month=${TODAY.slice(0, 7)}`]) {
    assert.match((await get(root, url)).body, FEE_KEY, url);
  }
  for (const [who, urls] of [
    [adm, [`/global/dashboard?from=${TODAY}&to=${TODAY}`, `/global/reports/daily?${q}`, `/global/reports/daily.csv?${q}`,
      `/global/reports/monthly?month=${TODAY.slice(0, 7)}`, `/global/reports/monthly.csv?month=${TODAY.slice(0, 7)}`, `/global/reports/statement?${q}`,
      `/global/reports/statement.csv?${q}`, `/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/m/${A.m.id}/reports/daily?${q}`, `/m/${A.m.id}/reports/statement?${q}`]],
    [owner, [`/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/m/${A.m.id}/reports/daily?${q}`, `/m/${A.m.id}/reports/daily.csv?${q}`,
      `/m/${A.m.id}/reports/monthly?month=${TODAY.slice(0, 7)}`, `/m/${A.m.id}/reports/statement?${q}`, `/m/${A.m.id}/reports/statement.csv?${q}`,
      `/m/${A.m.id}/transactions`, `/m/${A.m.id}/summary`]],
  ]) {
    for (const url of urls) {
      const body = (await get(who, url)).body;
      assert.doesNotMatch(body, FEE_KEY, url);
      if (url.includes('.csv')) assert.doesNotMatch(body, /\bfees?\b/, url);
    }
  }
});

test('the fee report lists every shop with its fees and the total, for the superadmin only', async (t) => {
  if (!dbOk) return t.skip();
  const C = await P.merchant('Shop C', 'fee-c'); // no fee set, no payments
  const d = (await get(root, `/fees/report?from=${TODAY}&to=${TODAY}&currency=USD`)).json();
  assert.equal(d.currency, 'USD');
  const by = Object.fromEntries(d.rows.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(by).sort(), ['Shop A', 'Shop B', 'Shop C']);
  assert.equal(d.rows[0].name, 'Shop A', 'most fees first');
  assert.deepEqual([by['Shop A'].fee_usd, by['Shop A'].received.count, by['Shop A'].received.fee, by['Shop A'].no_fee_count], ['0.25', 7, '1.20', 1]);
  assert.deepEqual([by['Shop A'].matched.count, by['Shop A'].matched.fee, by['Shop A'].unmatched.fee], [1, '0.25', '0.95']);
  assert.deepEqual([by['Shop C'].fee_usd, by['Shop C'].fee_khr, by['Shop C'].received.count], [null, null, 0]);
  assert.deepEqual([d.totals.received.count, d.totals.received.fee, d.totals.no_fee_count], [8, '1.25', 1]);
  const khr = (await get(root, `/fees/report?from=${TODAY}&to=${TODAY}&currency=KHR`)).json();
  assert.equal(khr.totals.received.fee, '400.00');

  const csv = (await get(root, `/fees/report.csv?from=${TODAY}&to=${TODAY}&currency=USD`)).body;
  assert.match(csv, /merchant code,merchant,currency,fee per payment now/);
  assert.match(csv, new RegExp(`${C.code},Shop C,USD,not set,0,0.00,0.00`));
  assert.match(csv, /,all shops,USD,,8,/);

  for (const s of [adm, owner]) {
    assert.equal((await s.get(`/fees/report?from=${TODAY}&to=${TODAY}`)).statusCode, 403);
    assert.equal((await s.get(`/fees/report.csv?from=${TODAY}&to=${TODAY}`)).statusCode, 403);
  }
});

// ---------- logs ----------

test('fee changes and fee requests show in the superadmin\'s logs only', async (t) => {
  if (!dbOk) return t.skip();
  const mine = (await get(root, '/logs/changes?action=fee.&limit=500')).json().data;
  const set = mine.find((x) => x.action === 'fee.set' && x.merchant_id === A.m.id && x.changes?.fee_usd?.[0] === null);
  assert.deepEqual(set.changes, { fee_usd: [null, '0.10'], fee_khr: [null, '400.00'] });
  assert.ok(mine.some((x) => x.action === 'fee.export'));
  assert.ok((await get(root, '/logs/requests?q=/admin/api/fees&limit=500')).json().data.length > 0);

  assert.deepEqual((await get(adm, '/logs/changes?action=fee.')).json().data, []);
  const admChanges = (await get(adm, '/logs/changes?limit=500')).json().data;
  assert.ok(admChanges.length > 0 && admChanges.every((x) => !x.action.startsWith('fee.')));
  assert.doesNotMatch((await get(adm, '/logs/changes.csv')).body, /fee\.(set|export)/);
  const admRequests = (await get(adm, '/logs/requests?limit=500')).json().data;
  assert.ok(admRequests.length > 0 && admRequests.every((x) => !x.path.startsWith('/admin/api/fees')));
  // a search cannot bring them back
  assert.ok((await get(adm, '/logs/requests?q=/admin/api/fees')).json().data.every((x) => !x.path.startsWith('/admin/api/fees')));
  assert.doesNotMatch((await get(adm, `/m/${A.m.id}/logs/changes?limit=500`)).body, /"fee\./);

  const shop = (await get(owner, `/m/${A.m.id}/logs/changes?limit=500`)).json().data;
  assert.ok(shop.length > 0 && shop.every((x) => !x.action.startsWith('fee.')));
  assert.deepEqual((await get(owner, `/m/${A.m.id}/logs/changes?q=0.10`)).json().data.filter((x) => x.action.startsWith('fee.')), []);
});

test('a payment written with others in one batch gets only its own shop\'s fee', async (t) => {
  if (!dbOk) return t.skip();
  const [a, b, loose] = [newTrx(), newTrx(), newTrx()];
  const row = (trxId, merchantId, accountId) => ({
    trxId, apv: '1', amount: '1.00', currency: 'USD', payerName: 'X', payerAccount: null, method: 'ABA PAY', merchant: 'BOU BIBI',
    paidAt: new Date(), receivedAt: new Date(), source: 'test', tgChatId: null, tgMessageId: null, rawText: `batch ${trxId}`, merchantId, accountId, reviewFlag: null,
  });
  const { Repo } = await import('../src/repo.js');
  const repo = new Repo(P.pool, { tables: P.tables, tzOffsetMinutes: tz });
  await repo.writeBatch([row(a, A.m.id, A.main.id), row(b, B.m.id, B.main.id), row(loose, null, null), row(a, A.m.id, A.main.id)], []);
  assert.deepEqual([await feeOfTrx(a), await feeOfTrx(b), await feeOfTrx(loose)], ['0.25', '0.07', null]);
});
