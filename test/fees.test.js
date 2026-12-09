// Platform fees: a % of each received payment — the platform default (0.8% from the start) or a shop's own rate —
// set by the superadmin only and locked on each payment when it reaches its shop; fee totals (received / matched /
// not matched) on dashboards, reports, the statement and the fee report — for the superadmin only, never for
// platform staff (even with every platform right) or shop users, logs included. Against the MariaDB in .env,
// throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr, newTrx } = await import('./helpers/platform.js');
const { feeRate } = await import('../src/merchants.js');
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
const MONTH = TODAY.slice(0, 7);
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
/** Any fee key in an answer: "fee", "fee_rate", "fee_default", "fee_sum", "received_fee", ... */
const FEE_KEY = /"(?:[a-z_]*_)?fee(?:_[a-z_]+)?"\s*:/;
const feeOfTrx = async (trx) => (await P.pool.query(`SELECT fee FROM ${P.tables.tx} WHERE trx_id = ?`, [trx]))[0].fee;
const pay = async (chatId, amount, opts = {}) => (await P.notify(chatId, { amount, ...opts })).trx;
const setDefault = (s, rate) => s.send('PUT', '/fees/default', { rate });
const setShop = (s, mid, rate) => s.send('PUT', `/fees/merchants/${mid}`, { rate });
const ok = async (res) => {
  const r = await res;
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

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
});

after(async () => {
  if (dbOk) await P.close();
});

// ---------- the rate ----------

test('a rate is a % from 0 to 20 with at most 3 decimals', () => {
  assert.equal(feeRate('0.8'), '0.800');
  assert.equal(feeRate(0.8), '0.800');
  assert.equal(feeRate('1.25'), '1.250');
  assert.equal(feeRate(' 0.875 '), '0.875');
  assert.equal(feeRate('0'), '0.000');
  assert.equal(feeRate('20'), '20.000');
  for (const v of ['-1', '20.001', '0.0001', 'abc', '', null, '1e1', '100', '0.8%', Number.NaN]) {
    assert.throws(() => feeRate(v), { statusCode: 400 }, String(v));
  }
});

// ---------- setting rates ----------

test('every shop pays the 0.8% default from the start; only the superadmin changes rates', async (t) => {
  if (!dbOk) return t.skip();
  const list = (await get(root, '/merchants')).json();
  assert.equal(list.fee_default, '0.800');
  for (const m of list.data) assert.deepEqual([m.fee_rate, m.fee_rate_now], [null, '0.800'], m.name);
  assert.doesNotMatch((await get(adm, '/merchants')).body, FEE_KEY, 'staff get no fee data with the shop list');

  for (const s of [adm, owner]) {
    assert.equal((await setDefault(s, '1')).statusCode, 403);
    assert.equal((await setShop(s, A.m.id, '1')).statusCode, 403);
  }
  for (const v of ['-1', '21', '0.0001', 'x', '']) {
    assert.equal((await setDefault(root, v)).statusCode, 400, v);
    assert.equal((await setShop(root, A.m.id, v)).statusCode, 400, `${v}: an empty rate is not "the default"`);
  }
  assert.equal((await root.send('PUT', '/fees/default', {})).statusCode, 400, 'a rate is required');
  assert.equal((await root.send('PUT', `/fees/merchants/${A.m.id}`, { rate: '1', merchant_id: B.m.id })).statusCode, 400);
  assert.equal((await setShop(root, 999_999, '1')).statusCode, 404);
  assert.deepEqual((await ok(setShop(root, B.m.id, '1.2'))).data, { merchant_id: B.m.id, fee_rate: '1.200' });
  const after = (await get(root, '/merchants')).json().data.find((m) => m.id === B.m.id);
  assert.deepEqual([after.fee_rate, after.fee_rate_now], ['1.200', '1.200']);
});

// ---------- fees locked on payments ----------

test('each payment keeps the fee its rate gave when it arrived, rounded half up per payment', async (t) => {
  if (!dbOk) return t.skip();
  // A pays the 0.8% default, B its own 1.2%
  const a1 = await pay(A.main.chatId, '12.50'); // 0.10
  const a2 = await pay(A.main.chatId, '1.88'); // 0.01504 -> 0.02
  const a3 = await pay(A.main.chatId, '0.05'); // 0.0004 -> 0.00
  const k1 = await pay(A.main.chatId, '10100', { currency: 'KHR' }); // 80.8 -> 81 riel
  const b1 = await pay(B.main.chatId, '10.00', { shop: 'SHOP B' }); // 0.12
  assert.deepEqual(await Promise.all([a1, a2, a3, k1, b1].map(feeOfTrx)), ['0.10', '0.02', '0.00', '81.00', '0.12']);

  // a new default reaches every shop without its own rate, for later payments only
  assert.deepEqual((await ok(setDefault(root, '1'))).data, { fee_rate: '1.000' });
  const a4 = await pay(A.main.chatId, '0.50'); // 0.005 -> 0.01 (half up)
  const k2 = await pay(A.main.chatId, '150', { currency: 'KHR' }); // 1.5 -> 2 riel
  const b2 = await pay(B.main.chatId, '10.00', { shop: 'SHOP B' }); // still 1.2%
  assert.deepEqual(await Promise.all([a4, k2, b2, a1].map(feeOfTrx)), ['0.01', '2.00', '0.12', '0.10']);

  // back to the default
  await ok(setShop(root, B.m.id, null));
  assert.equal(await feeOfTrx(await pay(B.main.chatId, '10.00', { shop: 'SHOP B' })), '0.10');
  // 0 = free
  await ok(setShop(root, B.m.id, '0'));
  assert.equal(await feeOfTrx(await pay(B.main.chatId, '10.00', { shop: 'SHOP B' })), '0.00');
  // flagged payments (another shop's name in the notice) are charged too
  assert.equal(await feeOfTrx(await pay(A.main.chatId, '3.00', { shop: 'SOMEONE ELSE' })), '0.03');
});

test('money that reaches a shop later takes that shop\'s rate; a move inside the shop keeps its fee', async (t) => {
  if (!dbOk) return t.skip();
  await ok(setShop(root, B.m.id, '1.5'));
  // a group no account is linked to yet: no shop, no fee
  const loose = await pay('-1009990001', '7.00');
  assert.equal(await feeOfTrx(loose), null);
  const move = (mid, aid) => root.send('POST', `/transactions/${loose}/move`, { merchant_id: mid, account_id: aid, reason: 'belongs elsewhere' });
  assert.equal((await move(A.m.id, A.main.id)).statusCode, 200);
  assert.equal(await feeOfTrx(loose), '0.07', 'A: the 1% default');
  assert.equal((await move(B.m.id, B.main.id)).statusCode, 200);
  assert.equal(await feeOfTrx(loose), '0.11', 'B: 1.5% of 7.00 = 0.105, half up');
  await ok(setShop(root, B.m.id, '2'));
  assert.equal((await move(B.m.id, B.second.id)).statusCode, 200);
  assert.equal(await feeOfTrx(loose), '0.11', 'same shop: the fee stays');
  B.loose = loose;
  // what the shops see of the move carries no fee
  assert.doesNotMatch((await get(owner, `/m/${A.m.id}/logs/changes?action=transaction.moved`)).body, FEE_KEY);

  // payments in a group before it is linked join the shop with its rate
  const chatId = '-1009990002';
  const early = await pay(chatId, '8.00');
  const actor = await P.ensureSuperadmin();
  const acc = await P.merchants.createAccount(A.m.id, { label: 'Third', khqr: makeKhqr('125101107900066', 'BOU BIBI') }, actor);
  const { code } = await P.merchants.createPairingCode(acc.id, A.m.id, actor);
  await P.merchants.pairChat(code, { chatId, title: 'Third group' });
  assert.equal(await feeOfTrx(early), '0.08');
});

test('payments written together in one batch each get their own shop\'s rate', async (t) => {
  if (!dbOk) return t.skip();
  const [a, b, loose] = [newTrx(), newTrx(), newTrx()];
  const row = (trxId, merchantId, accountId) => ({
    trxId, apv: '1', amount: '50.00', currency: 'USD', payerName: 'X', payerAccount: null, method: 'ABA PAY', merchant: 'BOU BIBI',
    paidAt: new Date(), receivedAt: new Date(), source: 'test', tgChatId: null, tgMessageId: null, rawText: `batch ${trxId}`, merchantId, accountId, reviewFlag: null,
  });
  const { Repo } = await import('../src/repo.js');
  const repo = new Repo(P.pool, { tables: P.tables, tzOffsetMinutes: tz });
  await repo.writeBatch([row(a, A.m.id, A.main.id), row(b, B.m.id, B.main.id), row(loose, null, null), row(a, A.m.id, A.main.id)], []);
  assert.deepEqual([await feeOfTrx(a), await feeOfTrx(b), await feeOfTrx(loose)], ['0.50', '1.00', null]);
});

// ---------- reports ----------

/** Fees of a shop's (or every shop's) payments today in a currency, straight from the table. */
async function feesToday(mid, currency = 'USD') {
  const [r] = await P.pool.query(
    `SELECT COUNT(*) AS n, SUM(fee) AS fee, SUM(IF(intent_id IS NOT NULL, fee, 0)) AS matched, SUM(IF(intent_id IS NULL, fee, 0)) AS unmatched,
            SUM(fee IS NULL) AS none
       FROM ${P.tables.tx} WHERE received_at >= CURDATE() AND merchant_id IS NOT NULL AND currency = ?${mid ? ' AND merchant_id = ?' : ''}`,
    mid ? [currency, mid] : [currency],
  );
  return { n: Number(r.n), fee: r.fee ?? '0.00', matched: r.matched ?? '0.00', unmatched: r.unmatched ?? '0.00', none: Number(r.none) };
}

test('the superadmin gets the fees of received, matched and not matched money; nobody else gets any fee', async (t) => {
  if (!dbOk) return t.skip();
  // one matched payment in shop A (the 1% default now), and one stored before fees existed
  const r = await P.call(A.key, 'POST', '/v1/payments', { currency: 'USD', amount: '12.00', account_id: A.main.id }, { headers: idem() });
  assert.equal(r.statusCode, 201, r.body);
  const paidTrx = await pay(A.main.chatId, r.json().data.pay_amount);
  await P.intents.runOnce();
  assert.equal(await feeOfTrx(paidTrx), '0.12');
  const legacy = await pay(A.main.chatId, '9.00');
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = NULL WHERE trx_id = ?`, [legacy]);
  A.legacy = legacy;

  const want = await feesToday(A.m.id);
  assert.ok(Number(want.matched) > 0 && Number(want.unmatched) > 0 && want.none === 1, JSON.stringify(want));
  const q = `from=${TODAY}&to=${TODAY}&currency=USD`;
  const daily = (await get(root, `/m/${A.m.id}/reports/daily?${q}`)).json();
  assert.deepEqual([daily.totals.received.count, daily.totals.received.fee, daily.totals.matched.fee, daily.totals.unmatched.fee],
    [want.n, want.fee, want.matched, want.unmatched]);
  assert.ok(daily.rows.every((x) => typeof x.received.fee === 'string' && typeof x.matched.fee === 'string'));

  const monthly = (await get(root, `/m/${A.m.id}/reports/monthly?month=${MONTH}&currency=USD`)).json();
  assert.equal(monthly.totals.received.fee, want.fee);
  assert.equal(monthly.days.find((x) => x.day === TODAY).matched.fee, want.matched);

  const dash = (await get(root, `/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`)).json();
  const usd = dash.money.find((m) => m.currency === 'USD');
  assert.deepEqual([usd.received.fee, usd.matched.fee, usd.unmatched.fee], [want.fee, want.matched, want.unmatched]);
  assert.equal(dash.money.find((m) => m.currency === 'KHR').received.fee, (await feesToday(A.m.id, 'KHR')).fee);

  const everyone = await feesToday(null);
  assert.equal((await get(root, `/global/dashboard?from=${TODAY}&to=${TODAY}`)).json().money.find((m) => m.currency === 'USD').received.fee, everyone.fee);
  const global = (await get(root, `/global/reports/daily?${q}`)).json();
  assert.equal(global.totals.received.fee, everyone.fee);
  assert.equal(global.rows.find((x) => x.id === B.m.id).received.fee, (await feesToday(B.m.id)).fee);

  const stm = (await get(root, `/m/${A.m.id}/reports/statement?${q}`)).json();
  assert.equal(stm.fee_sum, want.fee);
  assert.equal(stm.data.find((x) => x.trx_id === legacy).fee, null);
  assert.equal(stm.data.find((x) => x.trx_id === paidTrx).fee, '0.12');

  // CSVs: fee columns for the superadmin
  assert.match((await get(root, `/m/${A.m.id}/reports/daily.csv?${q}`)).body, /received amount,fees,matched/);
  assert.match((await get(root, `/global/reports/monthly.csv?month=${MONTH}&currency=USD`)).body, /not matched fees/);
  assert.match((await get(root, `/m/${A.m.id}/reports/statement.csv?${q}`)).body, /amount,fee,running total before/);

  // the check sees the superadmin's fees...
  for (const url of [`/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/global/reports/statement?${q}`, `/m/${A.m.id}/reports/monthly?month=${MONTH}`]) {
    assert.match((await get(root, url)).body, FEE_KEY, url);
  }
  // ...and finds none for platform staff with every platform right, or the shop's owner
  for (const [who, urls] of [
    [adm, [`/global/dashboard?from=${TODAY}&to=${TODAY}`, `/global/reports/daily?${q}`, `/global/reports/daily.csv?${q}`,
      `/global/reports/monthly?month=${MONTH}`, `/global/reports/monthly.csv?month=${MONTH}`, `/global/reports/statement?${q}`,
      `/global/reports/statement.csv?${q}`, `/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/m/${A.m.id}/reports/daily?${q}`, `/m/${A.m.id}/reports/statement?${q}`,
      `/m/${A.m.id}/transactions`, `/m/${A.m.id}/transactions.csv`]],
    [owner, [`/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, `/m/${A.m.id}/reports/daily?${q}`, `/m/${A.m.id}/reports/daily.csv?${q}`,
      `/m/${A.m.id}/reports/monthly?month=${MONTH}`, `/m/${A.m.id}/reports/statement?${q}`, `/m/${A.m.id}/reports/statement.csv?${q}`,
      `/m/${A.m.id}/summary`, `/m/${A.m.id}`]],
  ]) {
    for (const url of urls) {
      const body = (await get(who, url)).body;
      assert.doesNotMatch(body, FEE_KEY, url);
      if (url.includes('.csv')) assert.doesNotMatch(body, /\bfees?\b/, url);
    }
  }
});

test('the fee report lists every shop with its rate, its fees and the total, for the superadmin only', async (t) => {
  if (!dbOk) return t.skip();
  const C = await P.merchant('Shop C', 'fee-c'); // the default, no payments
  const d = (await get(root, `/fees/report?from=${TODAY}&to=${TODAY}&currency=USD`)).json();
  assert.equal(d.default_rate, '1.000');
  const by = Object.fromEntries(d.rows.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(by).sort(), ['Shop A', 'Shop B', 'Shop C']);
  assert.deepEqual([by['Shop A'].fee_rate, by['Shop A'].rate], [null, '1.000']);
  assert.deepEqual([by['Shop B'].fee_rate, by['Shop B'].rate], ['2.000', '2.000']);
  assert.deepEqual([by['Shop C'].rate, by['Shop C'].received.count, by['Shop C'].received.fee], ['1.000', 0, '0.00']);
  const a = await feesToday(A.m.id);
  assert.deepEqual([by['Shop A'].received.count, by['Shop A'].received.fee, by['Shop A'].matched.fee, by['Shop A'].unmatched.fee, by['Shop A'].no_fee_count],
    [a.n, a.fee, a.matched, a.unmatched, 1]);
  const all = await feesToday(null);
  assert.deepEqual([d.totals.received.count, d.totals.received.fee, d.totals.no_fee_count], [all.n, all.fee, 1]);
  assert.equal(d.rows.at(-1).name, 'Shop C', 'most fees first');
  assert.equal((await get(root, `/fees/report?from=${TODAY}&to=${TODAY}&currency=KHR`)).json().totals.received.fee, (await feesToday(null, 'KHR')).fee);

  const csv = (await get(root, `/fees/report.csv?from=${TODAY}&to=${TODAY}&currency=USD`)).body;
  assert.match(csv, /merchant code,merchant,currency,fee % now,rate set by,received/);
  assert.match(csv, new RegExp(`${C.code},Shop C,USD,1.000,default,0,0.00,0.00`));
  assert.match(csv, new RegExp(`${B.m.code},Shop B,USD,2.000,this shop,`));
  assert.match(csv, new RegExp(`,all shops,USD,,,${all.n},`));

  for (const s of [adm, owner]) {
    assert.equal((await s.get(`/fees/report?from=${TODAY}&to=${TODAY}`)).statusCode, 403);
    assert.equal((await s.get(`/fees/report.csv?from=${TODAY}&to=${TODAY}`)).statusCode, 403);
  }
});

/** The fees on the day `ago` days back (0 = today, local time) of all shops, or of one. */
async function feesOn(ago, currency, mid = null) {
  const [r] = await P.pool.query(
    `SELECT SUM(fee) AS fee FROM ${P.tables.tx} WHERE received_at >= CURDATE() - INTERVAL ? DAY AND received_at < CURDATE() - INTERVAL ? DAY
        AND merchant_id IS NOT NULL AND currency = ?${mid ? ' AND merchant_id = ?' : ''}`,
    mid ? [ago, ago - 1, currency, mid] : [ago, ago - 1, currency],
  );
  return r.fee ?? '0.00';
}

test('the fee report carries today\'s fees and yesterday\'s in its currency, whatever range is picked', async (t) => {
  if (!dbOk) return t.skip();
  const YESTERDAY = new Date(Date.now() + tz * 60_000 - 86_400_000).toISOString().slice(0, 10);
  await pay(A.main.chatId, '50.00', { receivedAt: new Date(Date.now() - 86_400_000) }); // 0.50 at the 1% default
  // a range that holds neither day
  const d = (await get(root, `/fees/report?from=2025-01-01&to=2025-01-31&currency=USD`)).json();
  assert.deepEqual(d.today, { day: TODAY, fee: await feesOn(0, 'USD') });
  assert.deepEqual(d.yesterday, { day: YESTERDAY, fee: await feesOn(1, 'USD') });
  assert.ok(Number(d.today.fee) > 0 && Number(d.yesterday.fee) >= 0.5, JSON.stringify([d.today, d.yesterday]));
  const k = (await get(root, `/fees/report?from=${TODAY}&to=${TODAY}&currency=KHR`)).json();
  assert.deepEqual([k.today.fee, k.yesterday.fee], [await feesOn(0, 'KHR'), await feesOn(1, 'KHR')]);
  assert.ok(Number(k.today.fee) > 0, 'KHR fees today come from the earlier tests');
});

test('the superadmin\'s dashboards carry each currency\'s fees of today and yesterday, for the today tile', async (t) => {
  if (!dbOk) return t.skip();
  const YESTERDAY = new Date(Date.now() + tz * 60_000 - 86_400_000).toISOString().slice(0, 10);
  // B had nothing yesterday: its own dashboard says 0.00 for yesterday while the platform's has A's 0.50
  for (const [url, mid] of [[`/global/dashboard?from=${TODAY}&to=${TODAY}`, null], [`/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, A.m.id],
    [`/m/${B.m.id}/dashboard?from=${TODAY}&to=${TODAY}`, B.m.id]]) {
    const money = (await get(root, url)).json().money;
    assert.ok(money.length > 0, url);
    for (const m of money) {
      assert.deepEqual([m.today, m.yesterday], [
        { day: TODAY, fee: await feesOn(0, m.currency, mid) }, { day: YESTERDAY, fee: await feesOn(1, m.currency, mid) },
      ], `${url} ${m.currency}`);
      assert.equal(m.today.fee, m.received.fee, 'a today range: today\'s fees are the range\'s');
    }
  }
  const usd = (u) => u.money.find((m) => m.currency === 'USD');
  assert.ok(Number(usd((await get(root, `/global/dashboard?from=${TODAY}&to=${TODAY}`)).json()).yesterday.fee) >= 0.5);
  assert.equal(usd((await get(root, `/m/${B.m.id}/dashboard?from=${TODAY}&to=${TODAY}`)).json()).yesterday.fee, '0.00');
  // platform staff and the shop's owner get none of it: the "nobody else gets any fee" test checks the same URLs
  for (const [who, url] of [[adm, `/global/dashboard?from=${TODAY}&to=${TODAY}`], [owner, `/m/${A.m.id}/dashboard?from=${TODAY}&to=${TODAY}`]]) {
    assert.ok((await get(who, url)).json().money.every((m) => !('today' in m) && !('yesterday' in m)), url);
  }
});

// ---------- logs ----------

test('rate changes and fee requests show in the superadmin\'s logs only', async (t) => {
  if (!dbOk) return t.skip();
  const mine = (await get(root, '/logs/changes?action=fee.&limit=500')).json().data;
  assert.deepEqual(mine.find((x) => x.action === 'fee.default_set').changes, { fee_rate: ['0.800', '1.000'] });
  const shopSets = mine.filter((x) => x.action === 'fee.set' && x.merchant_id === B.m.id).map((x) => x.changes.fee_rate).reverse();
  assert.deepEqual(shopSets, [[null, '1.200'], ['1.200', null], [null, '0.000'], ['0.000', '1.500'], ['1.500', '2.000']]);
  assert.ok(mine.some((x) => x.action === 'fee.export'));
  assert.ok((await get(root, '/logs/requests?q=/admin/api/fees&limit=500')).json().data.length > 0);

  assert.deepEqual((await get(adm, '/logs/changes?action=fee.')).json().data, []);
  const admChanges = (await get(adm, '/logs/changes?limit=500')).json().data;
  assert.ok(admChanges.length > 0 && admChanges.every((x) => !x.action.startsWith('fee.')));
  assert.doesNotMatch((await get(adm, '/logs/changes.csv')).body, /fee\.(set|default_set|export)/);
  const admRequests = (await get(adm, '/logs/requests?limit=500')).json().data;
  assert.ok(admRequests.length > 0 && admRequests.every((x) => !x.path.startsWith('/admin/api/fees')));
  // a search cannot bring them back
  assert.ok((await get(adm, '/logs/requests?q=/admin/api/fees')).json().data.every((x) => !x.path.startsWith('/admin/api/fees')));
  assert.doesNotMatch((await get(adm, `/m/${B.m.id}/logs/changes?limit=500`)).body, /"fee\./);

  const shop = (await get(owner, `/m/${A.m.id}/logs/changes?limit=500`)).json().data;
  assert.ok(shop.length > 0 && shop.every((x) => !x.action.startsWith('fee.')));
});

// ---------- earlier payments ----------

test('the superadmin works out fees for earlier payments at each shop\'s rate now; charged payments stay as they are', async (t) => {
  if (!dbOk) return t.skip();
  const YESTERDAY = new Date(Date.now() + tz * 60_000 - 86_400_000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000);
  // stored before fees existed: A yesterday, B yesterday, and A.legacy today (from the reports test)
  const aOld = await pay(A.main.chatId, '20.00', { receivedAt: yesterday });
  const bOld = await pay(B.main.chatId, '30.00', { shop: 'SHOP B', receivedAt: yesterday });
  const charged = await pay(A.main.chatId, '40.00', { receivedAt: yesterday });
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = NULL WHERE trx_id IN (?, ?)`, [aOld, bOld]);
  const chargedFee = await feeOfTrx(charged);
  assert.equal(chargedFee, '0.40');

  for (const s of [adm, owner]) {
    assert.equal((await s.get(`/fees/backfill?from=${YESTERDAY}&to=${TODAY}`)).statusCode, 403);
    assert.equal((await s.send('POST', '/fees/backfill', { from: YESTERDAY, to: TODAY })).statusCode, 403);
  }
  assert.equal((await root.get(`/fees/backfill?from=${TODAY}&to=${YESTERDAY}`)).statusCode, 400, 'from after to');
  assert.equal((await root.get('/fees/backfill?from=2026-02-30&to=2026-03-01')).statusCode, 400, 'not a day');
  assert.equal((await root.get(`/fees/backfill?from=${TODAY}`)).statusCode, 400, 'both ends');

  // what it would add: A at the 1% default, B at its own 2%
  const all = (await get(root, `/fees/backfill?from=${YESTERDAY}&to=${TODAY}`)).json();
  assert.deepEqual([all.count, all.currencies], [3, [{ currency: 'USD', count: 3, fee_before: '0.00', fee: '0.89' }]]); // 0.20 + 0.60 + 0.09
  const onlyB = (await get(root, `/fees/backfill?from=${YESTERDAY}&to=${TODAY}&merchant_id=${B.m.id}`)).json();
  assert.deepEqual([onlyB.count, onlyB.currencies[0].fee], [1, '0.60']);
  assert.deepEqual([await feeOfTrx(aOld), await feeOfTrx(bOld)], [null, null], 'a preview changes nothing');

  // one shop, one day
  assert.equal((await ok(root.send('POST', '/fees/backfill', { from: YESTERDAY, to: YESTERDAY, merchant_id: B.m.id }))).updated, 1);
  assert.deepEqual([await feeOfTrx(bOld), await feeOfTrx(aOld), await feeOfTrx(A.legacy)], ['0.60', null, null]);
  // the rest
  assert.equal((await ok(root.send('POST', '/fees/backfill', { from: YESTERDAY, to: TODAY }))).updated, 2);
  assert.deepEqual([await feeOfTrx(aOld), await feeOfTrx(A.legacy), await feeOfTrx(charged)], ['0.20', '0.09', chargedFee]);
  assert.equal((await get(root, `/fees/backfill?from=${YESTERDAY}&to=${TODAY}`)).json().count, 0, 'nothing left');
  assert.equal((await get(root, `/fees/report?from=${YESTERDAY}&to=${TODAY}&currency=USD`)).json().totals.no_fee_count, 0);

  // logged for the superadmin only
  const mine = (await get(root, '/logs/changes?action=fee.backfill')).json().data;
  assert.deepEqual(mine.map((x) => x.details.updated), [2, 1]);
  assert.deepEqual((await get(adm, '/logs/changes?action=fee.backfill')).json().data, []);
  assert.ok((await get(adm, '/logs/requests?limit=500')).json().data.every((x) => !x.path.startsWith('/admin/api/fees')));
});

test('a shop set to 0% has the fees it was already charged worked out again: recalc', async (t) => {
  if (!dbOk) return t.skip();
  const YESTERDAY = new Date(Date.now() + tz * 60_000 - 86_400_000).toISOString().slice(0, 10);
  const range = `from=${YESTERDAY}&to=${TODAY}`;
  const charged = Number((await feesToday(B.m.id)).fee);
  assert.ok(charged > 0, 'shop B was charged today');
  await ok(setShop(root, B.m.id, '0'));
  // without recalc nothing changes (every payment already has a fee)
  assert.equal((await get(root, `/fees/backfill?${range}&merchant_id=${B.m.id}`)).json().count, 0);
  const preview = (await get(root, `/fees/backfill?${range}&merchant_id=${B.m.id}&recalc=true`)).json();
  assert.equal(preview.recalc, true);
  const usd = preview.currencies.find((c) => c.currency === 'USD');
  assert.ok(usd.count > 0 && Number(usd.fee_before) > 0 && usd.fee === '0.00', JSON.stringify(preview));
  const aBefore = (await feesToday(A.m.id)).fee;
  const done = await ok(root.send('POST', '/fees/backfill', { from: YESTERDAY, to: TODAY, merchant_id: B.m.id, recalc: true }));
  assert.equal(done.updated, preview.count);
  assert.equal((await feesToday(B.m.id)).fee, '0.00');
  assert.equal((await feesToday(A.m.id)).fee, aBefore, 'other shops untouched');
  // payments already at 0.00 are not counted again
  assert.equal((await get(root, `/fees/backfill?${range}&merchant_id=${B.m.id}&recalc=true`)).json().count, 0);
  assert.equal((await get(root, '/logs/changes?action=fee.backfill')).json().data[0].details.recalc, true);
  await ok(setShop(root, B.m.id, '2'));
});

// ---------- upgrade ----------

test('startup migration: the fixed amounts of the first version go, the 0.8% default is seeded once and kept', async (t) => {
  if (!dbOk) return t.skip();
  const { migrate } = await import('../src/schema.js');
  const { tableNames } = await import('../src/config.js');
  // another start of the running platform keeps the default the superadmin changed
  await migrate(P.pool, P.tables);
  assert.equal(await P.merchants.feeDefault(), '1.000');
  // an install that ran the fixed-amount version (df8be5e)
  const old = tableNames(`zzfeo_${process.pid}_`);
  try {
    await migrate(P.pool, old);
    await P.pool.query(`ALTER TABLE ${old.merchants} DROP COLUMN fee_rate, ADD COLUMN fee_usd DECIMAL(18,2) NULL, ADD COLUMN fee_khr DECIMAL(18,2) NULL`);
    await P.pool.query(`DROP TABLE ${old.settings}`);
    await migrate(P.pool, old);
    const cols = (await P.pool.query(`SHOW COLUMNS FROM ${old.merchants}`)).map((c) => c.Field);
    assert.ok(cols.includes('fee_rate') && !cols.includes('fee_usd') && !cols.includes('fee_khr'), cols.join(','));
    const [row] = await P.pool.query(`SELECT value FROM ${old.settings} WHERE name = 'fee_rate'`);
    assert.equal(row.value, '0.800');
  } finally {
    await P.pool.query(`DROP TABLE IF EXISTS ${Object.values(old).join(', ')}`);
  }
});

test('shop users and the superadmin see each received payment\'s fee on the เงินเข้า page; platform staff never', async (t) => {
  if (!dbOk) return t.skip();
  const added = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'viewer@fee-a.test', name: 'V', role: 'viewer' });
  assert.equal(added.statusCode, 201, added.body);
  const viewer = await P.session('viewer@fee-a.test', added.json().temporary_password, { newPassword: 'Viewer-password-123' });
  const old = await pay(A.main.chatId, '3.21'); // a payment as stored before fees existed: no fee
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = NULL WHERE trx_id = ?`, [old]);
  for (const who of [owner, viewer, root]) {
    const rows = (await get(who, `/m/${A.m.id}/transactions?page_size=100`)).json().data;
    assert.ok(rows.length > 1);
    for (const r of rows) {
      assert.ok(Object.hasOwn(r, 'fee'), r.trx_id);
      assert.equal(r.fee, await feeOfTrx(r.trx_id), r.trx_id);
    }
    assert.equal(rows.find((r) => r.trx_id === old).fee, null, 'a payment from before fees keeps null');
  }
  const [header, ...lines] = (await get(owner, `/m/${A.m.id}/transactions.csv`)).body.replace(/^\ufeff/, '').trim().split('\r\n');
  assert.match(header, /,bank,fee$/);
  const csvRows = (await get(owner, `/m/${A.m.id}/transactions?page_size=100`)).json().data;
  assert.equal(lines[0].split(',').at(-1), csvRows[0].fee ?? '', 'newest row: its fee is the last cell');
  // platform staff with every platform right: the same pages, no fee at all
  assert.ok((await get(adm, `/m/${A.m.id}/transactions?page_size=100`)).json().data.every((r) => !Object.hasOwn(r, 'fee')));
  assert.match((await get(adm, `/m/${A.m.id}/transactions.csv`)).body.replace(/^\ufeff/, '').split('\r\n')[0], /,bank$/);
});
