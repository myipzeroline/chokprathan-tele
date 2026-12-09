// A shop's overview per bank account: each account's money per currency (matched / not matched / to review), its
// requests and its last payment, in rows that add up to the tiles; the Daily report names each account's bank.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, makeKhqr, WOORI_QR } = await import('./helpers/platform.js');
const { dbTimeToIso } = await import('../src/time.js');
const { config } = await import('../src/config.js');

let P;
let dbOk = true;
let W; // ABA + Woori + a spare account without money + "old" (disabled, with money) + "gone" (disabled, without)
let solo; // a shop with one account
let owner;
let soloOwner;
const tz = config.db.tzOffsetMinutes;

before(async () => {
  try {
    P = await startPlatform(`zzda_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const actor = await P.ensureSuperadmin();
  const m = await P.merchant('Shop W', 'shop-w');
  const ms = await P.merchant('Shop Solo', 'shop-solo');
  W = { m };
  W.aba = await P.account(m.id, makeKhqr('125101107900041', 'SHOP W'), { label: 'Main ABA' });
  W.woori = await P.account(m.id, WOORI_QR, { label: 'Main Woori' });
  W.spare = await P.account(m.id, makeKhqr('125101107900042', 'SHOP W'), { label: 'Spare' });
  W.old = await P.account(m.id, makeKhqr('125101107900043', 'SHOP W'), { label: 'Old' });
  W.gone = await P.account(m.id, makeKhqr('125101107900044', 'SHOP W'), { label: 'Gone' });
  solo = { m: ms, acct: await P.account(ms.id, makeKhqr('125101107900045', 'SHOP SOLO'), { label: 'Only account' }) };

  // requests per account: ABA 3 (2 paid), Woori 2 (1 paid)
  const request = async (acct, amount) => (await P.intents.create({
    merchantId: m.id, account: await P.merchants.accountForPayment(m.id, acct.id), input: { amount, currency: 'USD' },
  })).intent;
  const aba = [await request(W.aba, '10.00'), await request(W.aba, '11.00'), await request(W.aba, '12.00')];
  const woori = [await request(W.woori, '20.00'), await request(W.woori, '21.00')];
  await P.notify(W.aba.chatId, { amount: aba[0].pay_amount, shop: 'SHOP W' });
  await P.notify(W.aba.chatId, { amount: aba[1].pay_amount, shop: 'SHOP W' });
  await P.notify(W.woori.chatId, { bank: 'WOORI', amount: woori[0].pay_amount });
  await P.intents.runOnce();
  W.paid = { aba: Number(aba[0].pay_amount) + Number(aba[1].pay_amount), woori: Number(woori[0].pay_amount) };

  // money without a request: ABA 9.99, a flagged 7.77 (the notice names another shop), KHR 25000; Woori 0.10;
  // 5.00 to the account that is disabled afterwards; two 3.00 payments whose account goes missing / points to
  // another shop's account (they must still be counted, in one row)
  await P.notify(W.aba.chatId, { amount: '9.99', shop: 'SHOP W' });
  await P.notify(W.aba.chatId, { amount: '7.77', shop: 'SOMEONE ELSE' });
  await P.notify(W.aba.chatId, { amount: '25000', currency: 'KHR', shop: 'SHOP W' });
  await P.notify(W.woori.chatId, { bank: 'WOORI', amount: '0.10' });
  await P.notify(W.old.chatId, { amount: '5.00', shop: 'SHOP W' });
  const loose = await P.notify(W.aba.chatId, { amount: '3.00', shop: 'SHOP W' });
  const foreign = await P.notify(W.aba.chatId, { amount: '3.00', shop: 'SHOP W' });
  await P.pool.query(`UPDATE ${P.tables.tx} SET account_id = NULL WHERE trx_id = ?`, [loose.trx]);
  await P.pool.query(`UPDATE ${P.tables.tx} SET account_id = ? WHERE trx_id = ?`, [solo.acct.id, foreign.trx]);
  await P.merchants.updateAccount(W.old.id, m.id, { status: 'disabled' }, actor);
  await P.merchants.updateAccount(W.gone.id, m.id, { status: 'disabled' }, actor);
  await P.notify(solo.acct.chatId, { amount: '1.50', shop: 'SHOP SOLO' });

  owner = await P.session(m.ownerUser.email, m.ownerTemp, { newPassword: 'Owner-password-123' });
  soloOwner = await P.session(ms.ownerUser.email, ms.ownerTemp, { newPassword: 'Owner-password-123' });
});

after(async () => {
  if (dbOk) await P.close();
});

const get = async (s, url) => {
  const r = await s.get(url);
  assert.equal(r.statusCode, 200, `${url}: ${r.body}`);
  return r.json();
};
const entry = (d, currency) => d.money.find((x) => x.currency === currency);
const rowOf = (e, acct) => e.accounts.find((r) => r.id === (acct?.id ?? null));
const cents = (v) => Math.round(Number(v) * 100);
const zero = { count: 0, total: '0.00' };

// ---------- the shop dashboard ----------

test('the shop dashboard lists its accounts', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${W.m.id}/dashboard`);
  assert.deepEqual(d.accounts.map((a) => [a.id, a.label, a.bank, a.status]), [
    [W.aba.id, 'Main ABA', 'ABA', 'active'], [W.woori.id, 'Main Woori', 'WOORI', 'active'], [W.spare.id, 'Spare', 'ABA', 'active'],
    [W.old.id, 'Old', 'ABA', 'disabled'], [W.gone.id, 'Gone', 'ABA', 'disabled'],
  ]);
  assert.deepEqual(Object.keys(d.accounts[0]).sort(), ['bank', 'id', 'label', 'status']);
});

test('USD rows: every usable account, a disabled one with money, the no-account row, most money first', async (t) => {
  if (!dbOk) return t.skip();
  const usd = entry(await get(owner, `/m/${W.m.id}/dashboard`), 'USD');
  assert.deepEqual(usd.accounts.map((r) => r.id), [W.aba.id, W.woori.id, null, W.old.id, W.spare.id], 'gone (disabled, no money) is left out');
  const aba = rowOf(usd, W.aba);
  assert.equal(aba.received.count, 4);
  assert.equal(cents(aba.received.total), cents(W.paid.aba + 9.99 + 7.77));
  assert.deepEqual([aba.matched.count, cents(aba.matched.total)], [2, cents(W.paid.aba)]);
  assert.deepEqual(aba.unmatched, { count: 2, total: '17.76' });
  assert.deepEqual(aba.review, { count: 1, total: '7.77' });
  assert.deepEqual(aba.requests, { created: 3, paid: 2 });
  const woori = rowOf(usd, W.woori);
  assert.deepEqual([woori.received.count, woori.matched.count, woori.unmatched.total], [2, 1, '0.10']);
  assert.deepEqual(woori.requests, { created: 2, paid: 1 });
  const none = rowOf(usd, null);
  assert.deepEqual([none.received, none.matched, none.unmatched], [{ count: 2, total: '6.00' }, zero, { count: 2, total: '6.00' }]);
  assert.deepEqual(rowOf(usd, W.old).received, { count: 1, total: '5.00' });
  const spare = rowOf(usd, W.spare);
  assert.deepEqual([spare.received, spare.matched, spare.unmatched, spare.review], [zero, zero, zero, zero]);
  assert.deepEqual(spare.requests, { created: 0, paid: 0 });
  assert.equal(spare.last_received_at, null);
});

test('the rows add up to the tiles in each currency', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${W.m.id}/dashboard`);
  assert.deepEqual(d.money.map((e) => e.currency), ['USD', 'KHR']);
  for (const e of d.money) {
    for (const part of ['received', 'matched', 'unmatched', 'review']) {
      assert.equal(e.accounts.reduce((n, r) => n + r[part].count, 0), e[part].count, `${e.currency} ${part} count`);
      assert.equal(e.accounts.reduce((n, r) => n + cents(r[part].total), 0), cents(e[part].total), `${e.currency} ${part} amount`);
    }
  }
});

test('KHR rows: the KHR payment, zeros for the other usable accounts', async (t) => {
  if (!dbOk) return t.skip();
  const khr = entry(await get(owner, `/m/${W.m.id}/dashboard`), 'KHR');
  assert.deepEqual(khr.accounts.map((r) => r.id), [W.aba.id, W.woori.id, W.spare.id], 'no "old" row: it got no KHR');
  assert.deepEqual(rowOf(khr, W.aba).received, { count: 1, total: '25000.00' });
  assert.deepEqual(rowOf(khr, W.woori).received, zero);
});

test('the last payment is the latest of that account in the currency and range', async (t) => {
  if (!dbOk) return t.skip();
  const usd = entry(await get(owner, `/m/${W.m.id}/dashboard`), 'USD');
  const [{ at }] = await P.pool.query(`SELECT MAX(received_at) AS at FROM ${P.tables.tx} WHERE account_id = ? AND currency = 'USD'`, [W.aba.id]);
  assert.equal(Date.parse(rowOf(usd, W.aba).last_received_at), Date.parse(dbTimeToIso(at, tz)));
  const [{ at: khrAt }] = await P.pool.query(`SELECT MAX(received_at) AS at FROM ${P.tables.tx} WHERE account_id = ? AND currency = 'KHR'`, [W.aba.id]);
  const khr = entry(await get(owner, `/m/${W.m.id}/dashboard`), 'KHR');
  assert.equal(Date.parse(rowOf(khr, W.aba).last_received_at), Date.parse(dbTimeToIso(khrAt, tz)));
});

test('a one-account shop has one row and one account', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(soloOwner, `/m/${solo.m.id}/dashboard`);
  assert.deepEqual(d.accounts.map((a) => a.label), ['Only account']);
  assert.deepEqual(entry(d, 'USD').accounts.map((r) => [r.id, r.received.total]), [[solo.acct.id, '1.50']], 'the payment moved onto its account from shop W is not counted here');
});

test('the platform overview has no accounts', async (t) => {
  if (!dbOk) return t.skip();
  const d = await P.reports.dashboard({});
  assert.equal(d.accounts, undefined);
  assert.ok(d.money.length > 0);
  assert.ok(d.money.every((e) => e.accounts === undefined));
});

test('the per-account figures add no database connections at once: at most 5 with fees, 4 without, as before', async (t) => {
  if (!dbOk) return t.skip();
  const { Reports } = await import('../src/reports.js');
  const load = { now: 0, peak: 0 };
  const pool = {
    async query(...args) {
      load.peak = Math.max(load.peak, ++load.now);
      try {
        return await P.pool.query(...args);
      } finally {
        load.now--;
      }
    },
  };
  const reports = new Reports({ pool, tables: P.tables, tzOffsetMinutes: tz });
  const withFees = await reports.dashboard({ merchantId: W.m.id, withFees: true });
  assert.ok(withFees.money[0].accounts.length > 0, 'the rows are there');
  assert.ok(load.peak <= 5, `superadmin's load: ${load.peak} queries at once`);
  load.peak = 0;
  await reports.dashboard({ merchantId: W.m.id });
  assert.ok(load.peak <= 4, `a shop user's load: ${load.peak} queries at once`);
});

test('a payment that lands between the tiles and the rows is left to the next refresh, so the rows still add up', async (t) => {
  if (!dbOk) return t.skip();
  const { Reports } = await import('../src/reports.js');
  let landed = null;
  const pool = {
    async query(sql, params) {
      if (!landed && /a\.id = x\.account_id/.test(sql)) landed = await P.notify(W.woori.chatId, { bank: 'WOORI', amount: '1.23' });
      return P.pool.query(sql, params);
    },
  };
  const d = await new Reports({ pool, tables: P.tables, tzOffsetMinutes: tz }).dashboard({ merchantId: W.m.id });
  assert.equal(landed?.status, 'inserted');
  const usd = entry(d, 'USD');
  assert.equal(usd.accounts.reduce((n, r) => n + r.received.count, 0), usd.received.count);
  assert.equal(usd.accounts.reduce((n, r) => n + cents(r.received.total), 0), cents(usd.received.total));
  const next = entry(await get(owner, `/m/${W.m.id}/dashboard`), 'USD');
  assert.equal(next.received.count, usd.received.count + 1, 'the next refresh counts it, in the tiles and the rows');
  assert.equal(next.accounts.reduce((n, r) => n + r.received.count, 0), next.received.count);
});

test('a range without payments has no rows but still lists the accounts', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${W.m.id}/dashboard?from=2020-01-01&to=2020-01-31`);
  assert.deepEqual(d.money, []);
  assert.equal(d.accounts.length, 5);
});

// ---------- the Daily report ----------

const TODAY = new Date(Date.now() + tz * 60_000).toISOString().slice(0, 10);

test('daily rows name the bank of each account', async (t) => {
  if (!dbOk) return t.skip();
  const d = await get(owner, `/m/${W.m.id}/reports/daily?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.equal(d.rows.find((r) => r.name === 'Main Woori').bank, 'WOORI');
  assert.equal(d.rows.find((r) => r.name === 'Main ABA').bank, 'ABA');
  const all = await P.reports.reportDaily({ from: TODAY, to: TODAY, currency: 'USD' });
  assert.ok(all.rows.length > 0 && all.rows.every((r) => r.bank === undefined), 'platform rows are shops, without a bank');
});

test('the shop Daily CSV ends with the bank of each account', async (t) => {
  if (!dbOk) return t.skip();
  const res = await owner.get(`/m/${W.m.id}/reports/daily.csv?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.equal(res.statusCode, 200, res.body);
  const lines = res.body.trim().split('\r\n');
  assert.match(lines[0], /,bank$/);
  assert.match(lines.find((l) => l.startsWith('Main Woori,')), /,WOORI$/);
  assert.match(lines.find((l) => l.startsWith('Main ABA,')), /,ABA$/);
  const root = await rootSession();
  const all = await root.get(`/global/reports/daily.csv?from=${TODAY}&to=${TODAY}&currency=USD`);
  assert.equal(all.statusCode, 200, all.body);
  assert.doesNotMatch(all.body.split('\r\n')[0], /bank/, 'the platform CSV lists shops, without a bank column');
});

/** The superadmin, signed in with 2FA (platform report routes need it). */
async function rootSession() {
  const { totpAt } = await import('../src/security.js');
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  const step = Math.floor(Date.now() / 30_000);
  await first.send('POST', '/me/totp/enable', { code: totpAt(secret, step - 1) });
  return P.session(su.email, 'Root-password-123', { totpCode: totpAt(secret, step) });
}
