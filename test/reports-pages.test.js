// Report pages: daily (per account / per shop, vs the previous period), monthly (per day), the statement (running
// totals across pages and in the CSV) and amounts (by range, top amounts) — per currency, with their rights.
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
let root;
let owner;
let dbOk = true;
const tz = config.db.tzOffsetMinutes;
const localDay = (ms) => new Date(ms + tz * 60_000).toISOString().slice(0, 10);
const TODAY = localDay(Date.now());
const YESTERDAY = localDay(Date.now() - 86_400_000);
const PREV_MONTH = (() => {
  const d = new Date(`${TODAY.slice(0, 7)}-15T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
})();
/** Noon (local) of a YYYY-MM-DD day as a Date. */
const noonOf = (day) => new Date(Date.parse(`${day}T12:00:00Z`) - tz * 60_000);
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
  return r.json();
};
const request = async (key, body) => {
  const r = await P.call(key, 'POST', '/v1/payments', { currency: 'USD', ...body }, { headers: idem() });
  assert.equal(r.statusCode, 201, r.body);
  return r.json().data;
};
const setCreated = (id, at) => P.pool.query(`UPDATE ${P.tables.intents} SET created_at = ? WHERE public_id = ?`, [toDbTime(at, tz), id]);

before(async () => {
  try {
    P = await startPlatform(`zzrp_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'shop-a');
  const mb = await P.merchant('Shop B', 'shop-b');
  A = { m: ma, main: await P.account(ma.id, SHOP_QR_USD, { label: 'Main' }), second: await P.account(ma.id, makeKhqr('125101107900033', 'BOU BIBI'), { label: 'Second' }), key: await P.key(ma.id) };
  B = { m: mb, main: await P.account(mb.id, makeKhqr('125101107900044', 'SHOP B'), { label: 'B Main' }), key: await P.key(mb.id) };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
  owner = await P.session(ma.ownerUser.email, ma.ownerTemp, { newPassword: 'Owner-password-123' });

  // shop A today: Main gets a paid request's money, 20.00 not matched, 5.00 flagged (another shop's name), 25000 KHR;
  // Second gets 7.00; three requests on Main (paid, pending, cancelled); yesterday Main got 40.00
  const paid = await request(A.key, { amount: '10.00', account_id: A.main.id });
  await request(A.key, { amount: '11.00', account_id: A.main.id });
  const cancelled = await request(A.key, { amount: '12.00', account_id: A.main.id });
  assert.equal((await P.call(A.key, 'POST', `/v1/payments/${cancelled.id}/cancel`)).statusCode, 200);
  await P.notify(A.main.chatId, { amount: paid.pay_amount });
  await P.intents.runOnce();
  await P.notify(A.main.chatId, { amount: '20.00' });
  await P.notify(A.main.chatId, { amount: '5.00', shop: 'SOMEONE ELSE' });
  await P.notify(A.main.chatId, { amount: '25000', currency: 'KHR' });
  await P.notify(A.second.chatId, { amount: '7.00' });
  await P.notify(A.main.chatId, { amount: '40.00', receivedAt: new Date(Date.now() - 86_400_000) });
  A.paid = paid;
  // shop B today: 4.44
  await P.notify(B.main.chatId, { amount: '4.44', shop: 'SHOP B' });
  // shop A last month: day 03 two payments (30.00, 2.50) and two requests (one paid), day 10 one payment (8.00)
  await P.notify(A.main.chatId, { amount: '30.00', receivedAt: noonOf(`${PREV_MONTH}-03`) });
  await P.notify(A.main.chatId, { amount: '2.50', receivedAt: noonOf(`${PREV_MONTH}-03`) });
  await P.notify(A.main.chatId, { amount: '8.00', receivedAt: noonOf(`${PREV_MONTH}-10`) });
  for (const [i, amount] of ['50.00', '51.00'].entries()) {
    const r = await request(A.key, { amount, account_id: A.main.id });
    await setCreated(r.id, noonOf(`${PREV_MONTH}-03`));
    if (i === 0) await P.pool.query(`UPDATE ${P.tables.intents} SET status = 'paid', pending_slot = NULL WHERE public_id = ?`, [r.id]);
  }
});

after(async () => {
  if (dbOk) await P.close();
});

// ---------- daily ----------

test('daily: one row per ABA account of the shop, with requests and the previous period', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/daily?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.deepEqual(d.currencies, ['USD', 'KHR']);
  assert.deepEqual(d.previous, { from: YESTERDAY, to: YESTERDAY });
  const main = d.rows.find((r) => r.name === 'Main');
  const second = d.rows.find((r) => r.name === 'Second');
  assert.deepEqual([main.received.count, main.matched.count, main.unmatched.count], [3, 1, 2]);
  assert.equal(Number(main.received.total), Number(A.paid.pay_amount) + 25);
  assert.equal(Number(main.matched.total), Number(A.paid.pay_amount));
  assert.deepEqual(main.requests, { created: 3, paid: 1 });
  assert.equal(Number(main.prev_received_total), 40);
  assert.deepEqual([second.received.count, Number(second.received.total), second.requests.created], [1, 7, 0]);
  assert.equal(d.totals.received.count, 4);
  assert.equal(Number(d.totals.prev_received_total), 40);
  assert.equal(d.rows[0].name, 'Main', 'most money first');
});

test('daily: KHR stays apart from USD', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/daily?from=${TODAY}&to=${TODAY}&currency=KHR`);
  assert.equal(d.currency, 'KHR');
  assert.deepEqual([d.totals.received.count, Number(d.totals.received.total)], [1, 25000]);
  assert.deepEqual(d.totals.requests, { created: 0, paid: 0 });
});

test('daily on the platform: one row per shop', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(root, `/global/reports/daily?from=${TODAY}&to=${TODAY}&currency=USD`);
  const names = d.rows.map((r) => r.name);
  assert.ok(names.includes('Shop A') && names.includes('Shop B'));
  const b = d.rows.find((r) => r.name === 'Shop B');
  assert.deepEqual([b.received.count, Number(b.received.total)], [1, 4.44]);
  assert.match(b.code, /^M[A-Z0-9]{7}$/);
  assert.equal(d.totals.received.count, 5);
});

// ---------- monthly ----------

test('monthly: one row per day, empty days at zero, elapsed days for the average', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/monthly?month=${PREV_MONTH}&currency=USD`);
  const [y, mo] = PREV_MONTH.split('-').map(Number);
  const daysIn = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  assert.equal(d.days.length, daysIn);
  assert.equal(d.days_elapsed, daysIn, 'a past month: every day');
  const d3 = d.days[2];
  assert.equal(d3.day, `${PREV_MONTH}-03`);
  assert.deepEqual([d3.received.count, Number(d3.received.total)], [2, 32.5]);
  assert.deepEqual(d3.requests, { created: 2, paid: 1 });
  assert.deepEqual([d.days[9].received.count, d.days[4].received.count], [1, 0]);
  const yIn = YESTERDAY.startsWith(PREV_MONTH); // on the 1st of a month, yesterday's 40.00 falls in the previous month
  assert.deepEqual([d.totals.received.count, Number(d.totals.received.total)], [3 + (yIn ? 1 : 0), 40.5 + (yIn ? 40 : 0)]);
  const now = await get(owner, `/m/${A.m.id}/reports/monthly?currency=USD`);
  assert.equal(now.month, TODAY.slice(0, 7));
  assert.equal(now.days_elapsed, Number(TODAY.slice(8, 10)), 'this month: the days so far');
});

// ---------- statement ----------

test('statement: newest first, running totals that continue across pages and match the CSV', async (t) => {
  if (!dbOk) return t.skip();
  const from = `${PREV_MONTH}-01`;
  const url = `/m/${A.m.id}/reports/statement?from=${from}&to=${TODAY}&currency=USD`;
  const all = await get(owner, `${url}&page_size=100`);
  assert.equal(all.total, 8, 'USD only: 4 today + yesterday + 3 last month');
  const p1 = await get(owner, `${url}&page_size=3&page=1`);
  const p2 = await get(owner, `${url}&page_size=3&page=2`);
  assert.equal(p2.data[0].balance_after, p1.data[2].balance_before, 'page 2 continues page 1');
  assert.equal('rows' in all, false, 'the rows come once, as data');
  const oldest = all.data[all.data.length - 1];
  assert.deepEqual([Number(oldest.balance_before), oldest.amount], [0, '30.00'], 'the oldest row starts the period at zero');
  assert.equal(all.data[0].balance_after, all.sum, 'the newest row ends at the period total');
  assert.ok(all.data.every((r) => r.currency === 'USD'));
  const csv = await owner.get(`/m/${A.m.id}/reports/statement.csv?from=${from}&to=${TODAY}&currency=USD`);
  assert.equal(csv.statusCode, 200, csv.body);
  const lines = csv.body.trim().split('\r\n');
  assert.equal(lines.length, 1 + 8);
  assert.ok(lines[lines.length - 1].includes(all.sum), 'oldest first: the last line ends at the total');
});

test('statement: one account', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD&account_id=${A.second.id}`);
  assert.deepEqual([d.total, Number(d.sum)], [1, 7]);
});

test('statement on the platform: every shop, or one', async (t) => {
  if (!dbOk) return t.skip();
  const all = await get(root, `/global/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.equal(all.total, 5);
  assert.ok(all.data.some((r) => r.merchant_name === 'Shop B'));
  const one = await get(root, `/global/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD&merchant_id=${B.m.id}`);
  assert.deepEqual([one.total, Number(one.sum)], [1, 4.44]);
});

// ---------- amounts ----------

test('amounts: requests by amount and by range, with their outcomes', async (t) => {
  if (!dbOk) return t.skip();
  const reqs = [];
  for (const amount of ['3.00', '3.00', '3.00', '12.00', '12.00', '60.00']) reqs.push(await request(B.key, { amount, account_id: B.main.id }));
  await P.notify(B.main.chatId, { amount: reqs[0].pay_amount, shop: 'SHOP B' });
  await P.notify(B.main.chatId, { amount: reqs[5].pay_amount, shop: 'SHOP B' });
  await P.intents.runOnce();
  assert.equal((await P.call(B.key, 'POST', `/v1/payments/${reqs[1].id}/cancel`)).statusCode, 200);
  await P.pool.query(`UPDATE ${P.tables.intents} SET expires_at = ? WHERE public_id = ?`, [toDbTime(new Date(Date.now() - 60_000), tz), reqs[3].id]);
  const d = await get(root, `/global/reports/amounts?from=${TODAY}&to=${TODAY}&currency=USD&kind=requests&merchant_id=${B.m.id}`);
  assert.deepEqual(d.totals, { total: 6, paid: 2, cancelled: 1, expired: 1, pending: 2 });
  const three = d.top.find((x) => Number(x.amount) === 3);
  assert.deepEqual([three.total, three.paid, three.cancelled, three.pending], [3, 1, 1, 1]);
  assert.equal(d.top[0].amount, three.amount, 'most requested first');
  const range = (lo) => d.buckets.find((b) => b.from === lo);
  assert.deepEqual([range(0).total, range(10).total, range(50).total, range(5).total], [3, 2, 1, 0]);
  assert.equal(d.buckets.at(-1).to, null, 'the last range is open');
  const rx = await get(owner, `/m/${A.m.id}/reports/amounts?from=${TODAY}&to=${TODAY}&currency=USD&kind=received`);
  assert.deepEqual(rx.totals, { total: 4, matched: 1, unmatched: 3, review: 1 }, 'not matched includes the one that needs review');
});

// ---------- rights ----------

test('report pages follow the report rights', async (t) => {
  if (!dbOk) return t.skip();
  const mk = async (email, role, permissions) => {
    const made = await owner.send('POST', `/m/${A.m.id}/users`, { email, name: email.split('@')[0], role, ...(permissions && { permissions }) });
    assert.equal(made.statusCode, 201, made.body);
    return P.session(email, made.json().temporary_password, { newPassword: 'Helper-password-123' });
  };
  const dev = await mk('dev@shop-a.test', 'developer');
  const viewer = await mk('viewer@shop-a.test', 'viewer');
  for (const page of ['daily', 'monthly', 'statement', 'amounts']) {
    assert.equal((await dev.get(`/m/${A.m.id}/reports/${page}`)).statusCode, 403, `${page}: needs reports.view`);
    assert.equal((await owner.get(`/m/${B.m.id}/reports/${page}`)).statusCode, 404, `${page}: another shop`);
    assert.equal((await viewer.get(`/m/${A.m.id}/reports/${page}`)).statusCode, 200, `${page}: a viewer may read`);
  }
  assert.equal((await viewer.get(`/m/${A.m.id}/reports/statement.csv`)).statusCode, 403, 'CSV needs reports.export');
  assert.equal((await owner.get('/global/reports/daily')).statusCode, 403, 'a shop user is not the platform');
  const sup = await root.send('POST', '/platform-users', { email: 'support@platform.test', name: 'Support', role: 'platform_support' });
  const s = await P.session('support@platform.test', sup.json().temporary_password, { newPassword: 'Staff-password-123' });
  const sec = (await s.send('POST', '/me/totp/setup')).json().secret;
  await s.send('POST', '/me/totp/enable', { code: await codeFor(sec) });
  assert.equal((await s.get('/global/reports/daily')).statusCode, 403, 'platform staff without the report right');
});

test('a shop cannot read the reports of another shop through the query string', async (t) => {
  if (!dbOk) return t.skip();
  for (const url of [`/m/${A.m.id}/reports/daily`, `/m/${A.m.id}/reports/monthly`, `/m/${A.m.id}/reports/amounts?kind=received`, `/m/${A.m.id}/daily`]) {
    const sep = url.includes('?') ? '&' : '?';
    const own = await owner.get(url);
    const forged = await owner.get(`${url}${sep}merchantId=${B.m.id}`);
    assert.ok(forged.statusCode === 400 || JSON.stringify(forged.json()) === JSON.stringify(own.json()), `${url}: ${forged.statusCode} ${forged.body.slice(0, 160)}`);
  }
  for (const url of [`/m/${A.m.id}/reports/daily.csv`, `/m/${A.m.id}/reports/monthly.csv`, `/m/${A.m.id}/daily.csv`]) {
    const forged = await owner.get(`${url}?merchantId=${B.m.id}`);
    assert.ok(forged.statusCode === 400 || !forged.body.includes('B Main'), `${url}: ${forged.statusCode}`);
  }
});

test('the statement lists single payments: it needs transactions.view too and carries no payer data', async (t) => {
  if (!dbOk) return t.skip();
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'rep@shop-a.test', name: 'Rep', role: 'custom', permissions: ['reports.view', 'reports.export'] });
  assert.equal(made.statusCode, 201, made.body);
  const rep = await P.session('rep@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  assert.equal((await rep.get(`/m/${A.m.id}/reports/statement`)).statusCode, 403, 'payment-level data');
  assert.equal((await rep.get(`/m/${A.m.id}/reports/statement.csv`)).statusCode, 403);
  assert.equal((await rep.get(`/m/${A.m.id}/reports/daily`)).statusCode, 200, 'totals stay open to reports.view');
  const d = await get(owner, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.ok(d.data.length > 0);
  assert.equal(d.data.some((r) => 'payer_name' in r || 'payer_account' in r), false, 'no payer data');
});

test('a statement CSV cut short says so in its last row', async (t) => {
  if (!dbOk) return t.skip();
  const csv = await P.reports.statementCsv({ merchantId: A.m.id, from: `${PREV_MONTH}-01`, to: TODAY, currency: 'USD', max: 3 });
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 1 + 3 + 1);
  assert.match(lines.at(-1), /3 of 8/);
});

test('the month must be 01–12', async (t) => {
  if (!dbOk) return t.skip();
  const r = await owner.get(`/m/${A.m.id}/reports/monthly?month=2026-13`);
  assert.equal(r.statusCode, 400);
  assert.doesNotMatch(r.body, /[\u0E00-\u0E7F]/, 'refused by the schema, before any Thai message');
});

test('KHR has its own running total', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=KHR`);
  assert.equal(d.total, 1);
  assert.deepEqual([Number(d.data[0].balance_before), Number(d.data[0].balance_after)], [0, 25000]);
});

test("a statement for another shop's account is empty", async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD&account_id=${B.main.id}`);
  assert.deepEqual([d.total, d.data.length], [0, 0]);
});

test('platform CSV exports work and are recorded', async (t) => {
  if (!dbOk) return t.skip();
  for (const page of ['daily', 'monthly', 'statement']) {
    const r = await root.get(`/global/reports/${page}.csv?currency=USD`);
    assert.equal(r.statusCode, 200, `${page}: ${r.body}`);
    assert.match(r.headers['content-type'], /text\/csv/);
  }
  const logged = await P.audit.list({ action: 'report.export_global', limit: 50 });
  for (const page of ['daily', 'monthly', 'statement']) assert.ok(logged.some((x) => x.details?.report === page), `${page} export recorded`);
});

test('platform finance staff read the reports', async (t) => {
  if (!dbOk) return t.skip();
  const made = await root.send('POST', '/platform-users', { email: 'finance@platform.test', name: 'Finance', role: 'platform_finance' });
  assert.equal(made.statusCode, 201, made.body);
  const s = await P.session('finance@platform.test', made.json().temporary_password, { newPassword: 'Staff-password-123' });
  const sec = (await s.send('POST', '/me/totp/setup')).json().secret;
  await s.send('POST', '/me/totp/enable', { code: await codeFor(sec) });
  for (const page of ['daily', 'monthly', 'statement', 'amounts']) assert.equal((await s.get(`/global/reports/${page}`)).statusCode, 200, page);
});

test('a reviewed payment keeps its note in the statement', async (t) => {
  if (!dbOk) return t.skip();
  const [flagged] = (await get(owner, `/m/${A.m.id}/transactions?status=flagged&page_size=10`)).data;
  assert.equal((await owner.send('POST', `/m/${A.m.id}/transactions/${flagged.trx_id}/review`, { reason: 'checked with the branch' })).statusCode, 200);
  const d = await get(owner, `/m/${A.m.id}/reports/statement?from=${TODAY}&to=${TODAY}&currency=USD&page_size=100`);
  assert.equal(d.data.find((x) => x.trx_id === flagged.trx_id)?.review_note, 'checked with the branch');
});

test('the statement leaves order details to the payment-requests right', async (t) => {
  if (!dbOk) return t.skip();
  const range = `from=${PREV_MONTH}-01&to=${TODAY}&currency=USD&page_size=100`;
  const hidden = (rows) => rows.some((x) => 'customer_ref' in x || 'order_id' in x);
  // a shop role with the statement but not the payment requests
  const made = await owner.send('POST', `/m/${A.m.id}/users`, { email: 'ledger@shop-a.test', name: 'Ledger', role: 'custom', permissions: ['reports.view', 'reports.export', 'transactions.view'] });
  assert.equal(made.statusCode, 201, made.body);
  const s = await P.session('ledger@shop-a.test', made.json().temporary_password, { newPassword: 'Helper-password-123' });
  const d = await get(s, `/m/${A.m.id}/reports/statement?${range}`);
  assert.ok(d.data.some((x) => x.intent_id), 'linked payments are listed');
  assert.equal(hidden(d.data), false, 'no customer ref or request id');
  const csv = await s.get(`/m/${A.m.id}/reports/statement.csv?${range}`);
  assert.equal(csv.statusCode, 200, csv.body);
  assert.doesNotMatch(csv.body.split('\r\n')[0], /customer/, 'no customer column');
  assert.ok((await get(owner, `/m/${A.m.id}/reports/statement?${range}`)).data.some((x) => x.order_id), 'the owner still sees them');
  // platform staff with the reports right only
  const staff = await root.send('POST', '/platform-users', { email: 'reports@platform.test', name: 'Reports', role: 'platform_custom', permissions: ['platform.reports.view'] });
  assert.equal(staff.statusCode, 201, staff.body);
  const ps = await P.session('reports@platform.test', staff.json().temporary_password, { newPassword: 'Staff-password-123' });
  const sec = (await ps.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await ps.send('POST', '/me/totp/enable', { code: await codeFor(sec) })).statusCode, 200);
  const g = await get(ps, `/global/reports/statement?${range}`);
  assert.ok(g.data.some((x) => x.intent_id));
  assert.equal(hidden(g.data), false, 'platform: no customer ref or request id without the shops right');
  assert.ok((await get(root, `/global/reports/statement?${range}`)).data.some((x) => x.order_id), 'the superadmin still sees them');
});

test('a day that is not on the calendar is refused by the reports', async (t) => {
  if (!dbOk) return t.skip();
  const r = await owner.get(`/m/${A.m.id}/reports/daily?from=2026-11-31&to=2026-12-01`);
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().message, 'ไม่มีวันที่นี้ในปฏิทิน');
});
