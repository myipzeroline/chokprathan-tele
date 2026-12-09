// Dashboards and long lists: matched / not-matched totals per currency, request outcomes, the daily series and
// top shops; then paging and search on received payments, payment requests and payments without a shop.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');
const { toDbTime } = await import('../src/time.js');
const { config } = await import('../src/config.js');

let P;
let A;
let B;
let C;
let root;
let owner;
let dbOk = true;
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

before(async () => {
  try {
    P = await startPlatform(`zzdb_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'shop-a');
  const mb = await P.merchant('Shop B', 'shop-b');
  const mc = await P.merchant('Shop C', 'shop-c');
  A = { m: ma, acct: await P.account(ma.id, SHOP_QR_USD), key: await P.key(ma.id) };
  B = { m: mb, acct: await P.account(mb.id, makeKhqr('125101107900011', 'SHOP B')) };
  C = { m: mc };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
  owner = await P.session(ma.ownerUser.email, ma.ownerTemp, { newPassword: 'Owner-password-123' });

  // shop A: 5 requests (2 paid by matching payments, 1 pending, 1 cancelled, 1 expired), 3 payments that match no
  // request (one of them flagged: the notice names another shop), 1 KHR payment; shop B: 1 payment
  const reqs = [];
  for (const amount of ['11.00', '12.00', '13.00', '14.00', '15.00']) {
    const r = await P.call(A.key, 'POST', '/v1/payments', { amount, currency: 'USD' }, { headers: idem() });
    assert.equal(r.statusCode, 201, r.body);
    reqs.push(r.json().data);
  }
  await P.notify(A.acct.chatId, { amount: reqs[0].pay_amount });
  await P.notify(A.acct.chatId, { amount: reqs[1].pay_amount });
  await P.intents.runOnce(); // match them to their requests
  assert.equal((await P.call(A.key, 'POST', `/v1/payments/${reqs[3].id}/cancel`)).statusCode, 200);
  await P.pool.query(`UPDATE ${P.tables.intents} SET expires_at = ? WHERE public_id = ?`,
    [toDbTime(new Date(Date.now() - 3_600_000), config.db.tzOffsetMinutes), reqs[4].id]);
  await P.notify(A.acct.chatId, { amount: '9.99' });
  await P.notify(A.acct.chatId, { amount: '8.88' });
  await P.notify(A.acct.chatId, { amount: '7.77', shop: 'SOMEONE ELSE' });
  await P.notify(A.acct.chatId, { amount: '25000', currency: 'KHR' });
  await P.notify(B.acct.chatId, { amount: '4.44', shop: 'SHOP B' });
  A.paid = [reqs[0].pay_amount, reqs[1].pay_amount].map(Number);
});

after(async () => {
  if (dbOk) await P.close();
});

const usd = (d) => d.money.find((x) => x.currency === 'USD');
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

// ---------- dashboard ----------

test('the shop dashboard counts matched and not-matched payments per currency', async (t) => {
  if (!dbOk) return t.skip();
  const res = await owner.get(`/m/${A.m.id}/dashboard`);
  assert.equal(res.statusCode, 200, res.body);
  const d = res.json();
  const u = usd(d);
  assert.equal(u.received.count, 5);
  assert.equal(u.matched.count, 2);
  assert.ok(near(u.matched.total, A.paid[0] + A.paid[1]), u.matched.total);
  assert.equal(u.unmatched.count, 3);
  assert.ok(near(u.unmatched.total, 9.99 + 8.88 + 7.77), u.unmatched.total);
  assert.equal(u.review.count, 1);
  assert.ok(near(u.review.total, 7.77));
  const khr = d.money.find((x) => x.currency === 'KHR');
  assert.equal(khr.received.count, 1, 'KHR stays apart from USD');
  assert.ok(near(khr.unmatched.total, 25000));
  assert.deepEqual(d.requests, { created: 5, paid: 2, pending: 1, expired: 1, cancelled: 1 });
  const today = d.daily.filter((r) => r.currency === 'USD');
  assert.equal(today.reduce((n, r) => n + r.matched_count, 0), 2);
  assert.equal(today.reduce((n, r) => n + r.unmatched_count, 0), 3);
  assert.equal(d.top_shops, undefined, 'top shops are for the platform only');
  assert.match(d.range.from, /^\d{4}-\d{2}-\d{2}$/);
});

test('the platform dashboard adds every shop and ranks the top shops', async (t) => {
  if (!dbOk) return t.skip();
  const d = (await root.get('/global/dashboard')).json();
  assert.equal(usd(d).received.count, 6, 'shop B counted too');
  assert.equal(usd(d).unmatched.count, 4);
  assert.deepEqual(d.top_shops.filter((x) => x.currency === 'USD').map((x) => x.name), ['Shop A', 'Shop B']);
  assert.equal(d.top_shops.find((x) => x.name === 'Shop A' && x.currency === 'USD').count, 5);
});

test('a shop with no payments gets an empty dashboard, not errors', async (t) => {
  if (!dbOk) return t.skip();
  const d = (await root.get(`/m/${C.m.id}/dashboard`)).json();
  assert.deepEqual(d.money, []);
  assert.deepEqual(d.daily, []);
  assert.deepEqual(d.daily_prior, []);
  assert.deepEqual(d.requests, { created: 0, paid: 0, pending: 0, expired: 0, cancelled: 0 });
});

test('dashboards follow the same rights as the overviews', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal((await owner.get('/global/dashboard')).statusCode, 403, 'a shop user is not the platform');
  assert.equal((await owner.get(`/m/${B.m.id}/dashboard`)).statusCode, 404, 'another shop');
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'nolook@shop-a.test', name: 'No Look', role: 'custom', permissions: ['users.view'] });
  const s = await P.session('nolook@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  assert.equal((await s.get(`/m/${A.m.id}/dashboard`)).statusCode, 403, 'needs overview.view');
  const range = (await owner.get(`/m/${A.m.id}/dashboard?from=2020-01-01&to=2020-01-31`)).json();
  assert.deepEqual(range.money, [], 'a range without payments');
});

test('per-shop totals and the daily series need report rights', async (t) => {
  if (!dbOk) return t.skip();
  // platform support: the overview without the all-shops report
  const sup = await root.send('POST', '/platform-users', { email: 'support@platform.test', name: 'Support', role: 'platform_support' });
  assert.equal(sup.statusCode, 201, sup.body);
  const s = await P.session('support@platform.test', sup.json().temporary_password, { newPassword: 'Staff-password-123' });
  const secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await s.send('POST', '/me/totp/enable', { code: await codeFor(secret) })).statusCode, 200);
  const d = await s.get('/global/dashboard');
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().top_shops, undefined, 'per-shop totals belong to the all-shops report');
  assert.equal(usd(d.json()).received.count, 6, 'the platform totals stay');
  // a shop developer: the overview without reports
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'dev@shop-a.test', name: 'Dev', role: 'developer' });
  assert.equal(made.statusCode, 201, made.body);
  const dev = await P.session('dev@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  const dd = (await dev.get(`/m/${A.m.id}/dashboard?from=2020-01-01&to=2020-01-31`)).json();
  assert.equal(dd.daily, undefined, 'the daily series is a report');
  assert.equal(dd.daily_prior, undefined, 'and so are the days before it');
  const own = (await owner.get(`/m/${A.m.id}/dashboard`)).json().range;
  assert.deepEqual(dd.range, own, 'a range outside the last 30 days falls back to them');
  const one = (await dev.get(`/m/${A.m.id}/dashboard?from=${own.to}&to=${own.to}`)).json();
  assert.deepEqual(one.range, { from: own.to, to: own.to }, 'any range inside the last 30 days');
  assert.equal(one.daily, undefined, 'still no daily series');
  assert.equal(one.hourly, undefined, 'nor the hours of one day');
  assert.equal(usd(dd).received.count, 5);
});

test('one day comes by the hour with the week before it; a longer range comes with the 7 days before it', async (t) => {
  if (!dbOk) return t.skip();
  const tz = config.db.tzOffsetMinutes;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const local = (ms) => new Date(ms + tz * 60_000).toISOString();
  const hourKey = (ms) => local(ms).slice(0, 13).replace('T', ' ');
  const dayKey = (ms) => local(ms).slice(0, 10);
  const mD = await P.merchant('Shop D', 'shop-d');
  const acct = await P.account(mD.id, makeKhqr('125101107900077', 'SHOP D'));
  const now = Date.now();
  for (const [ago, amount] of [[0, '5.00'], [2 * HOUR, '6.00'], [3 * DAY, '7.00'], [9 * DAY, '8.00']]) {
    await P.notify(acct.chatId, { amount, shop: 'SHOP D', receivedAt: new Date(now - ago) });
  }
  const today = dayKey(now);
  const usdRows = (rows) => rows.filter((r) => r.currency === 'USD');

  // today: the last 24 hours (ending with this hour) and the 7 days before them
  const d = (await root.get(`/m/${mD.id}/dashboard?from=${today}&to=${today}`)).json();
  assert.equal(d.hourly.start, hourKey(now - 23 * HOUR), 'the last 24 hours end with this hour');
  assert.deepEqual(usdRows(d.hourly.rows).map((r) => [r.hour, r.unmatched_total, r.unmatched_count, r.matched_count]), [
    [hourKey(now - 3 * DAY), '7.00', 1, 0], [hourKey(now - 2 * HOUR), '6.00', 1, 0], [hourKey(now), '5.00', 1, 0],
  ], 'hours with money, oldest first; 9 days ago is outside');
  assert.equal(d.daily_prior, undefined, 'one day: its hours carry the week before');

  // another single day: that day's hours from 00
  const past = dayKey(now - 3 * DAY);
  const p = (await root.get(`/m/${mD.id}/dashboard?from=${past}&to=${past}`)).json();
  assert.equal(p.hourly.start, `${past} 00`);
  assert.ok(usdRows(p.hourly.rows).some((r) => r.hour === hourKey(now - 3 * DAY) && r.unmatched_total === '7.00'));

  // a longer range: the days as before, plus the 7 days before `from`
  const from = dayKey(now - 2 * DAY);
  const w = (await root.get(`/m/${mD.id}/dashboard?from=${from}&to=${today}`)).json();
  assert.equal(w.hourly, undefined);
  assert.deepEqual(usdRows(w.daily_prior).map((r) => [r.day, r.unmatched_total]), [[dayKey(now - 9 * DAY), '8.00'], [dayKey(now - 3 * DAY), '7.00']]);
  assert.ok(usdRows(w.daily).every((r) => r.day >= from), 'daily keeps to the range');
});

// ---------- paging and search ----------

const page = async (s, url) => {
  const r = await s.get(url);
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

test('received payments come a page at a time, newest first, with the total', async (t) => {
  if (!dbOk) return t.skip();
  const all = await page(owner, `/m/${A.m.id}/transactions?page_size=100`);
  assert.equal(all.total, 6);
  assert.equal(all.data.length, 6);
  const p1 = await page(owner, `/m/${A.m.id}/transactions?page=1&page_size=4`);
  const p2 = await page(owner, `/m/${A.m.id}/transactions?page=2&page_size=4`);
  assert.deepEqual([p1.total, p1.page, p1.page_size, p1.data.length], [6, 1, 4, 4]);
  assert.deepEqual([p2.total, p2.page, p2.data.length], [6, 2, 2]);
  assert.deepEqual([...p1.data, ...p2.data].map((x) => x.trx_id), all.data.map((x) => x.trx_id), 'page 2 holds the next rows');
  const past = await page(owner, `/m/${A.m.id}/transactions?page=9&page_size=4`);
  assert.deepEqual([past.total, past.data.length], [6, 0], 'past the end: no rows, and the total to step back with');
});

test('search finds received payments by Trx ID, payer, order or exact amount', async (t) => {
  if (!dbOk) return t.skip();
  const find = (text, extra = '') => page(owner, `/m/${A.m.id}/transactions?q=${encodeURIComponent(text)}${extra}`);
  const all = (await page(owner, `/m/${A.m.id}/transactions?page_size=100`)).data;
  const loose = all.find((x) => x.currency === 'USD' && !x.intent_id && !x.review_flag);
  assert.deepEqual((await find(loose.trx_id)).data.map((x) => x.trx_id), [loose.trx_id], 'Trx ID');
  await P.pool.query(`UPDATE ${P.tables.tx} SET payer_name = 'SOK DARA' WHERE trx_id = ?`, [loose.trx_id]);
  assert.deepEqual((await find('sok da')).data.map((x) => x.trx_id), [loose.trx_id], 'payer, any case');
  const matched = all.find((x) => x.intent_id);
  assert.ok((await find(matched.claimed_ref.toUpperCase())).data.some((x) => x.trx_id === matched.trx_id), 'order, any case');
  const amt = await find('8.88');
  assert.deepEqual([amt.total, amt.data.map((x) => x.amount)], [1, ['8.88']], 'exact amount');
  assert.equal((await find('$8.88')).total, 1, 'with the currency sign');
  assert.equal((await find('25,000')).total, 1, 'with a thousands separator');
  assert.equal((await find('8.88', '&status=linked')).total, 0, 'inside the other filters');
});

test('% and _ in a search are plain characters; quotes, Thai text and long input are safe', async (t) => {
  if (!dbOk) return t.skip();
  const find = (text) => owner.get(`/m/${A.m.id}/transactions?q=${encodeURIComponent(text)}`);
  const [first] = (await page(owner, `/m/${A.m.id}/transactions?page_size=1`)).data;
  await P.pool.query(`UPDATE ${P.tables.tx} SET payer_name = 'MR 100%_OFF' WHERE trx_id = ?`, [first.trx_id]);
  assert.equal((await find('%')).json().total, 1, '% is not "everything"');
  assert.equal((await find('_')).json().total, 1, '_ is not "any character"');
  assert.equal((await find('0%_o')).json().total, 1);
  for (const text of ["O'Brien", 'ร้านกาแฟ', '\\', '!', '"; DROP TABLE x; --']) {
    const r = await find(text);
    assert.equal(r.statusCode, 200, `${text}: ${r.body}`);
    assert.equal(r.json().total, 0, text);
  }
  assert.equal((await find('x'.repeat(101))).statusCode, 400, 'at most 100 characters');
});

test('payments without a shop page and search the same way', async (t) => {
  if (!dbOk) return t.skip();
  for (const amount of ['1.11', '2.22', '3.33']) await P.notify(-1009111222333, { amount });
  const p1 = await page(root, '/unrouted?page_size=2');
  assert.deepEqual([p1.total, p1.page, p1.data.length], [3, 1, 2]);
  assert.equal((await page(root, '/unrouted?page=2&page_size=2')).data.length, 1);
  assert.deepEqual((await page(root, '/unrouted?q=2.22')).data.map((x) => x.amount), ['2.22']);
  assert.equal((await page(root, `/unrouted?q=${encodeURIComponent('ร้าน')}`)).total, 0);
});

test('payment requests page and search by order, public id, customer or amount', async (t) => {
  if (!dbOk) return t.skip();
  const base = `/m/${A.m.id}/payments`;
  const all = await page(owner, `${base}?page_size=100`);
  assert.equal(all.total, 5);
  const p2 = await page(owner, `${base}?page=2&page_size=3`);
  assert.deepEqual([p2.total, p2.page, p2.data.length], [5, 2, 2]);
  assert.deepEqual([...(await page(owner, `${base}?page_size=3`)).data, ...p2.data].map((x) => x.id), all.data.map((x) => x.id));
  const one = all.data.find((x) => x.status === 'pending');
  const ids = async (text, extra = '') => (await page(owner, `${base}?q=${encodeURIComponent(text)}${extra}`)).data.map((x) => x.id);
  assert.deepEqual(await ids(one.order_ref.toUpperCase()), [one.id], 'order ref, any case');
  assert.deepEqual(await ids(one.id), [one.id], 'public id');
  await P.pool.query(`UPDATE ${P.tables.intents} SET customer_ref = 'cust-42' WHERE public_id = ?`, [one.id]);
  assert.deepEqual(await ids('CUST-42'), [one.id], 'customer ref');
  assert.deepEqual(await ids(one.pay_amount), [one.id], 'amount');
  assert.deepEqual(await ids(one.order_ref, '&status=paid'), [], 'inside the status filter');
  assert.equal((await page(owner, `${base}?q=${encodeURIComponent('%')}`)).total, 0, '% is literal');
  assert.equal((await owner.get(`${base}?q=${encodeURIComponent('ร้านกาแฟ')}`)).statusCode, 200);
});

test('the CSV export follows the filters and the search, never a page', async (t) => {
  if (!dbOk) return t.skip();
  const lines = async (qs) => {
    const r = await owner.get(`/m/${A.m.id}/transactions.csv${qs}`);
    assert.equal(r.statusCode, 200, r.body);
    return r.body.trim().split('\r\n').length - 1;
  };
  const total = (await page(owner, `/m/${A.m.id}/transactions?page_size=1`)).total;
  assert.equal(await lines('?page=2&page_size=1'), total, 'every row, whatever page the screen is on');
  assert.equal(await lines('?q=8.88'), 1);
});

test('a flagged payment linked to its order by hand no longer needs review anywhere', async (t) => {
  if (!dbOk) return t.skip();
  const [flagged] = (await page(owner, `/m/${A.m.id}/transactions?status=flagged`)).data;
  assert.equal(flagged.amount, '7.77');
  assert.equal((await owner.get(`/m/${A.m.id}/summary`)).json().data.flagged_today, 1);
  const req = (await P.call(A.key, 'POST', '/v1/payments', { amount: '7.00', currency: 'USD' }, { headers: idem() })).json().data;
  const linked = await owner.send('POST', `/m/${A.m.id}/payments/match`, { order_ref: req.order_ref, trx_id: flagged.trx_id, force: true, reason: 'customer sent the slip' });
  assert.equal(linked.statusCode, 200, linked.body);
  assert.equal((await page(owner, `/m/${A.m.id}/transactions?status=flagged`)).total, 0, 'the "needs review" filter');
  assert.equal((await owner.get(`/m/${A.m.id}/summary`)).json().data.flagged_today, 0, "the shop overview's today list");
  assert.equal((await root.get('/global/summary')).json().data.flagged_today, 0, 'the platform overview');
  assert.equal(usd((await owner.get(`/m/${A.m.id}/dashboard`)).json()).review.count, 0, 'the dashboard tile');
});

test('received payments carry their order: QR amount, price, creation time and customer', async (t) => {
  if (!dbOk) return t.skip();
  // its own forced link: a 9.50 order paid with 9.75 (no earlier test needed)
  const own = (await P.call(A.key, 'POST', '/v1/payments', { amount: '9.50', currency: 'USD' }, { headers: idem() })).json().data;
  const { trx: ownTrx } = await P.notify(A.acct.chatId, { amount: '9.75' });
  const linked = await owner.send('POST', `/m/${A.m.id}/payments/match`, { order_ref: own.order_ref, trx_id: ownTrx, force: true, reason: 'paid a little more' });
  assert.equal(linked.statusCode, 200, linked.body);
  const rows = (await page(owner, `/m/${A.m.id}/transactions?page_size=100`)).data;
  const paid = rows.find((x) => x.intent_id && !['7.77', '9.75'].includes(x.amount)); // matched by the system, not forced
  await P.pool.query(`UPDATE ${P.tables.intents} SET customer_ref = 'cust-7' WHERE id = ?`, [paid.intent_id]);
  const row = (await page(owner, `/m/${A.m.id}/transactions?q=${paid.trx_id}`)).data[0];
  assert.match(row.order_id, /^[\w-]{8,}$/);
  assert.equal(row.order_pay_amount, row.amount, 'a matched payment paid its QR amount');
  assert.match(row.order_amount, /^\d+\.\d{2}$/);
  assert.equal(row.customer_ref, 'cust-7');
  assert.ok(Date.parse(row.order_created_at) <= Date.parse(row.received_at), 'the QR came before the money');
  const forced = rows.find((x) => x.trx_id === ownTrx);
  assert.equal(forced.order_id, own.id, "the request's own public id");
  // the order's QR asked for a unique amount a few cents off its price; the payment brought 9.75
  assert.deepEqual([forced.order_amount, forced.amount], ['9.50', '9.75'], 'a forced link keeps both amounts');
  assert.notEqual(forced.order_pay_amount, forced.amount);
  const loose = rows.find((x) => !x.intent_id);
  assert.deepEqual([loose.order_id, loose.order_amount, loose.order_pay_amount, loose.order_created_at, loose.customer_ref], [null, null, null, null, null]);
});

test('payment requests carry the payment that paid them', async (t) => {
  if (!dbOk) return t.skip();
  const all = (await page(owner, `/m/${A.m.id}/payments?page_size=100`)).data;
  const paid = all.find((x) => x.status === 'paid' && x.matched_by === 'auto');
  assert.equal(paid.payer_name, 'TEST PAYER');
  assert.match(paid.payer_account ?? '', /999/);
  assert.equal(paid.paid_amount, paid.pay_amount, 'it paid its QR amount');
  assert.ok(Date.parse(paid.money_at) >= Date.parse(paid.created_at) && Date.parse(paid.money_at) <= Date.now(), 'the money came after the QR');
  const forced = all.find((x) => x.amount === '7.00');
  assert.deepEqual([forced.status, forced.matched_by, forced.paid_amount], ['paid', 'manual', '7.77']);
  assert.ok(Date.parse(forced.money_at) < Date.parse(forced.paid_at), 'a manual link: the money arrived before someone linked it');
  const pending = all.find((x) => x.status === 'pending');
  assert.deepEqual([pending.paid_amount, pending.payer_name, pending.payer_account, pending.money_at], [null, null, null, null]);
  const api = (await P.call(A.key, 'GET', `/v1/payments/${paid.id}`)).json().data;
  for (const k of ['paid_amount', 'payer_name', 'payer_account', 'money_at']) assert.equal(k in api, false, `${k} stays out of the API`);
});

test('payer data on payment requests needs the received-payments right', async (t) => {
  if (!dbOk) return t.skip();
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'dev2@shop-a.test', name: 'Dev Two', role: 'developer' });
  assert.equal(made.statusCode, 201, made.body);
  const dev = await P.session('dev2@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  const paid = (await page(dev, `/m/${A.m.id}/payments?status=paid&page_size=100`)).data;
  assert.ok(paid.length > 0);
  for (const k of ['payer_name', 'payer_account', 'paid_amount', 'paid_currency', 'money_at']) {
    assert.equal(paid.some((x) => k in x), false, `${k} needs transactions.view`);
  }
  assert.ok((await page(owner, `/m/${A.m.id}/payments?status=paid&page_size=100`)).data.some((x) => x.payer_name), 'the owner still sees them');
});

test('a forced link across currencies keeps each amount in its own currency', async (t) => {
  if (!dbOk) return t.skip();
  const khr = (await page(owner, `/m/${A.m.id}/transactions?q=25000&page_size=10`)).data.find((x) => x.currency === 'KHR' && !x.intent_id);
  const req = (await P.call(A.key, 'POST', '/v1/payments', { amount: '6.00', currency: 'USD' }, { headers: idem() })).json().data;
  const linked = await owner.send('POST', `/m/${A.m.id}/payments/match`, { order_ref: req.order_ref, trx_id: khr.trx_id, force: true, reason: 'paid in riel' });
  assert.equal(linked.statusCode, 200, linked.body);
  const row = (await page(owner, `/m/${A.m.id}/payments?q=${req.id}`)).data[0];
  assert.deepEqual([row.currency, row.paid_currency, row.paid_amount], ['USD', 'KHR', '25000.00']);
  const tx = (await page(owner, `/m/${A.m.id}/transactions?q=${khr.trx_id}`)).data[0];
  assert.deepEqual([tx.currency, tx.order_currency], ['KHR', 'USD']);
});

test('the console shows a request QR through its own route: signed in, own shop, only while payable', async (t) => {
  if (!dbOk) return t.skip();
  const req = (await P.call(A.key, 'POST', '/v1/payments', { amount: '3.00', currency: 'USD' }, { headers: idem() })).json().data;
  const png = await owner.get(`/m/${A.m.id}/payments/${req.id}/qr.png`);
  assert.equal(png.statusCode, 200, png.body);
  assert.match(png.headers['content-type'], /image\/png/);
  assert.equal((await root.get(`/m/${B.m.id}/payments/${req.id}/qr.png`)).statusCode, 404, "another shop's request");
  const paid = (await page(owner, `/m/${A.m.id}/payments?status=paid&page_size=1`)).data[0];
  assert.equal((await owner.get(`/m/${A.m.id}/payments/${paid.id}/qr.png`)).statusCode, 410, 'paid: no QR');
  const anon = await P.app.inject({ method: 'GET', url: `/admin/api/m/${A.m.id}/payments/${req.id}/qr.png` });
  assert.equal(anon.statusCode, 401, 'signed in only');
});

test('order details on received payments need the payment-requests right', async (t) => {
  if (!dbOk) return t.skip();
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'txonly@shop-a.test', name: 'Tx Only', role: 'custom', permissions: ['transactions.view'] });
  assert.equal(made.statusCode, 201, made.body);
  const s = await P.session('txonly@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  const rows = (await page(s, `/m/${A.m.id}/transactions?page_size=100`)).data;
  assert.ok(rows.some((x) => x.intent_id), 'linked payments are listed');
  for (const k of ['order_id', 'order_amount', 'order_pay_amount', 'order_created_at', 'order_currency', 'customer_ref']) {
    assert.equal(rows.some((x) => k in x), false, `${k} needs payments.view`);
  }
  assert.ok((await page(owner, `/m/${A.m.id}/transactions?page_size=100`)).data.some((x) => x.order_id), 'the owner still sees them');
});

test("the overview's latest list skips the count", async (t) => {
  if (!dbOk) return t.skip();
  const d = await page(owner, `/m/${A.m.id}/transactions?page_size=10&count=0`);
  assert.equal(d.total, null);
  assert.ok(d.data.length > 0 && d.data.length <= 10);
});

test('payment requests are indexed by creation time', async (t) => {
  if (!dbOk) return t.skip();
  const [{ n }] = await P.pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'created_at' AND seq_in_index = 1`,
    [P.tables.intents]);
  assert.ok(Number(n) >= 1, 'an index that starts with created_at');
});

test('payments without a shop stay out of the dashboards', async (t) => {
  if (!dbOk) return t.skip();
  const before = usd((await root.get('/global/dashboard')).json()).received;
  await P.notify(-1009111222444, { amount: '99.99' });
  assert.deepEqual(usd((await root.get('/global/dashboard')).json()).received, before);
});

test('the platform dashboard is refused to staff without the overview right', async (t) => {
  if (!dbOk) return t.skip();
  const made = await root.send('POST', '/platform-users', { email: 'logs@platform.test', name: 'Logs', role: 'platform_custom', permissions: ['platform.logs.view'] });
  assert.equal(made.statusCode, 201, made.body);
  const s = await P.session('logs@platform.test', made.json().temporary_password, { newPassword: 'Staff-password-123' });
  const secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await s.send('POST', '/me/totp/enable', { code: await codeFor(secret) })).statusCode, 200);
  assert.equal((await s.get('/global/dashboard')).statusCode, 403);
});

test('a received-payments CSV cut at the export limit says so in its last row', async (t) => {
  if (!dbOk) return t.skip();
  const { total } = await page(owner, `/m/${A.m.id}/transactions?page_size=1`);
  assert.ok(total > 2);
  const cut = await P.reports.transactionsCsv({ merchantId: A.m.id, max: 2 });
  const lines = cut.text.trim().split('\r\n');
  assert.equal(lines.length, 1 + 2 + 1);
  assert.match(lines.at(-1), new RegExp(`the newest 2 of ${total} payments`));
  assert.deepEqual([cut.rows, cut.total], [2, total]);
  const whole = await P.reports.transactionsCsv({ merchantId: A.m.id });
  assert.equal(whole.text.trim().split('\r\n').length, 1 + total, 'no note when nothing is cut');
  // the route exports the same and records how many of how many
  const r = await owner.get(`/m/${A.m.id}/transactions.csv`);
  assert.equal(r.statusCode, 200);
  const [logged] = await P.audit.list({ action: 'transactions.export', limit: 1 });
  assert.deepEqual([logged.details.rows, logged.details.total], [total, total]);
});
