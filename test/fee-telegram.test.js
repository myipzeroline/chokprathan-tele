// The superadmin's fee report in Telegram: linking a private chat with a one-time link, the message (yesterday and
// the month up to yesterday, per currency and shop), the daily send at 09:00 (once a day, kept across restarts,
// retried after a failure) and the console routes, superadmin only. Against the MariaDB in .env, throw-away
// tables; the Bot API is a fake that keeps what it was asked to send.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { startPlatform, SHOP_QR_USD, makeKhqr } = await import('./helpers/platform.js');
const { FeeTelegram } = await import('../src/fee-telegram.js');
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
const lastSteps = new Map();
async function codeFor(secret) {
  const into = Date.now() % 30_000;
  if (into > 27_000) await new Promise((r) => setTimeout(r, 30_050 - into));
  const now = Math.floor(Date.now() / 30_000);
  const step = Math.max((lastSteps.get(secret) ?? 0) + 1, now - 1);
  lastSteps.set(secret, step);
  return totpAt(secret, step);
}
/** A local wall-clock time as a Date. */
const at = (day, hhmm) => new Date(Date.parse(`${day}T${hhmm}:00Z`) - tz * 60_000);
const sent = () => P.tgSent.filter((c) => c.method === 'sendMessage');
const codeOf = (url) => new URL(url).searchParams.get('start');

before(async () => {
  try {
    P = await startPlatform(`zztg_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const ma = await P.merchant('Shop A', 'tg-a');
  const mb = await P.merchant('Shop B', 'tg-b');
  A = { m: ma, main: await P.account(ma.id, SHOP_QR_USD, { label: 'Main' }) };
  B = { m: mb, main: await P.account(mb.id, makeKhqr('125101107900044', 'SHOP B'), { label: 'B Main' }) };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
  const st = (await root.send('POST', '/platform-users', { email: 'adm@tg.test', name: 'Adm', role: 'platform_admin' })).json();
  adm = await P.session('adm@tg.test', st.temporary_password, { newPassword: 'Staff-password-123' });
  const admSecret = (await adm.send('POST', '/me/totp/setup')).json().secret;
  assert.equal((await adm.send('POST', '/me/totp/enable', { code: await codeFor(admSecret) })).statusCode, 200);
  owner = await P.session(ma.ownerUser.email, ma.ownerTemp, { newPassword: 'Owner-password-123' });

  // November 2026 at the 0.8% default: 14th A $10 + $20 and B $5 and A ៛25,000; 10th A $50; 15th A $7 (the day of
  // the report: not in it); 31 Oct A $9 (the month before)
  const noon = (day) => at(day, '12:00');
  for (const [chat, amount, day, extra] of [
    [A.main.chatId, '10.00', '2026-11-14'], [A.main.chatId, '20.00', '2026-11-14'], [B.main.chatId, '5.00', '2026-11-14', { shop: 'SHOP B' }],
    [A.main.chatId, '25000', '2026-11-14', { currency: 'KHR' }], [A.main.chatId, '50.00', '2026-11-10'], [A.main.chatId, '7.00', '2026-11-15'],
    [A.main.chatId, '9.00', '2026-10-31'],
  ]) await P.notify(chat, { amount, receivedAt: noon(day), ...extra });
});

after(async () => {
  if (dbOk) await P.close();
});

test('the report: fees only, yesterday and the month up to yesterday, in total and per shop', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal(await P.feeTelegram.message('2026-11-15'), [
    '📊 ค่าธรรมเนียม',
    '',
    'เมื่อวาน 14 พ.ย.: $0.28 · ៛200',
    '• Shop A $0.24 · ៛200',
    '• Shop B $0.04',
    '',
    'เดือนนี้ 1–14 พ.ย.: $0.68 · ៛200',
    '• Shop A $0.64 · ៛200',
    '• Shop B $0.04',
  ].join('\n'));
  // on the 1st: the last day and the whole month before
  assert.equal(await P.feeTelegram.message('2026-12-01'), [
    '📊 ค่าธรรมเนียม',
    '',
    'เมื่อวาน 30 พ.ย.: ไม่มีเงินเข้า',
    '',
    'เดือนที่แล้ว 1–30 พ.ย.: $0.74 · ៛200',
    '• Shop A $0.70 · ៛200',
    '• Shop B $0.04',
  ].join('\n'));
  // the 2nd: the month so far is one day
  assert.match(await P.feeTelegram.message('2026-11-02'), /^เดือนนี้ 1 พ\.ย\.: ไม่มีเงินเข้า$/m);
  // a day without money
  assert.match(await P.feeTelegram.message('2026-09-10'), /เมื่อวาน 9 ก\.ย\.: ไม่มีเงินเข้า\n\nเดือนนี้ 1–9 ก\.ย\.: ไม่มีเงินเข้า$/);
  // a shop at 0% is left out of the list
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = 0 WHERE merchant_id = ? AND received_at >= '2026-11-14' AND received_at < '2026-11-15'`, [B.m.id]);
  assert.doesNotMatch(await P.feeTelegram.message('2026-11-15'), /Shop B/);
  // payments without a fee are pointed out
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = NULL WHERE received_at >= '2026-11-10' AND received_at < '2026-11-11'`);
  assert.match(await P.feeTelegram.message('2026-11-15'), /\n\n⚠️ มีเงินเข้าที่ยังไม่คิดค่าธรรมเนียม กด "คำนวณย้อนหลัง" ในหน้าค่าธรรมเนียม$/);
  await P.pool.query(`UPDATE ${P.tables.tx} SET fee = NULL WHERE merchant_id = ? AND received_at >= '2026-11-14' AND received_at < '2026-11-15'`, [B.m.id]);
  await P.txAdmin.backfillFees({ from: '2026-11-10', to: '2026-11-14', dryRun: false });
  assert.match(await P.feeTelegram.message('2026-11-15'), /^• Shop B \$0\.04$/m, 'back as it was');
});

test('a suspended shop is left out of the report, its lines and its share of the totals', async (t) => {
  if (!dbOk) return t.skip();
  await P.merchants.update(B.m.id, { status: 'suspended' }, await P.ensureSuperadmin());
  try {
    assert.equal(await P.feeTelegram.message('2026-11-15'), [
      '📊 ค่าธรรมเนียม',
      '',
      'เมื่อวาน 14 พ.ย.: $0.24 · ៛200',
      '• Shop A $0.24 · ៛200',
      '',
      'เดือนนี้ 1–14 พ.ย.: $0.64 · ៛200',
      '• Shop A $0.64 · ៛200',
    ].join('\n'));
  } finally {
    await P.merchants.update(B.m.id, { status: 'active' }, await P.ensureSuperadmin());
  }
});

test('with exchange rates the totals also show baht, and the rates used close the report', async (t) => {
  if (!dbOk) return t.skip();
  const silent = { child: () => ({ info() {}, warn() {} }) };
  const make = (rates) => new FeeTelegram({
    pool: P.pool, tables: P.tables, reports: P.reports, tzOffsetMinutes: tz, logger: silent, fx: { toThb: async () => rates },
  });
  assert.equal(await make({ USD: 34, KHR: 34 / 4000 }).message('2026-11-15'), [
    '📊 ค่าธรรมเนียม',
    '',
    'เมื่อวาน 14 พ.ย.: $0.28 · ៛200 ≈ ฿11.22',
    '• Shop A $0.24 · ៛200',
    '• Shop B $0.04',
    '',
    'เดือนนี้ 1–14 พ.ย.: $0.68 · ៛200 ≈ ฿24.82',
    '• Shop A $0.64 · ៛200',
    '• Shop B $0.04',
    '',
    'อัตรา 1 USD = 34.00 บาท · 1,000 KHR = 8.50 บาท',
  ].join('\n'));
  // no KHR rate: no baht where KHR is part of the total
  assert.doesNotMatch(await make({ USD: 34, KHR: null }).message('2026-11-15'), /฿/);
  // rates not available: said in one line
  assert.match(await make(null).message('2026-11-15'), /\n\n\(ไม่มียอดบาท: ดึงอัตราแลกเปลี่ยนไม่สำเร็จ\)$/);
  // a day without money: no rate line
  assert.doesNotMatch(await make({ USD: 34, KHR: 34 / 4000 }).message('2026-09-10'), /อัตรา|฿/);
});

test('only the superadmin sees and changes the Telegram report', async (t) => {
  if (!dbOk) return t.skip();
  const st = (await root.get('/fees/telegram')).json().data;
  assert.deepEqual([st.linked, st.ready, st.hour, st.bot], [false, true, 9, 'fee_test_bot']);
  for (const s of [adm, owner]) {
    assert.equal((await s.get('/fees/telegram')).statusCode, 403);
    for (const url of ['/fees/telegram/link', '/fees/telegram/test', '/fees/telegram/unlink']) assert.equal((await s.send('POST', url)).statusCode, 403, url);
  }
  const notLinked = await root.send('POST', '/fees/telegram/test');
  assert.deepEqual([notLinked.statusCode, notLinked.json().error], [409, 'not_linked']);
});

test('a one-time link from the console links the private chat that presses Start', async (t) => {
  if (!dbOk) return t.skip();
  const link = (await root.send('POST', '/fees/telegram/link')).json().data;
  assert.match(link.url, /^https:\/\/t\.me\/fee_test_bot\?start=[A-Za-z0-9_-]{32}$/);
  assert.equal(await P.feeTelegram.linkChat({ chatId: '5550001', code: 'x'.repeat(32) }), false, 'a wrong code');
  // an expired code
  const old = (await root.send('POST', '/fees/telegram/link')).json().data;
  await P.pool.query(`UPDATE ${P.tables.settings} SET value = JSON_SET(value, '$.expires_at', 1) WHERE name = 'fee_tg_code'`);
  assert.equal(await P.feeTelegram.linkChat({ chatId: '5550001', code: codeOf(old.url) }), false, 'expired');
  // a new link replaces the old one; it works once
  const fresh = (await root.send('POST', '/fees/telegram/link')).json().data;
  assert.equal(await P.feeTelegram.linkChat({ chatId: '5550001', code: codeOf(link.url) }), false, 'replaced');
  assert.equal(await P.feeTelegram.linkChat({ chatId: '5550001', code: codeOf(fresh.url), name: 'Root Person', username: 'rootp' }), true);
  assert.equal(await P.feeTelegram.linkChat({ chatId: '5550002', code: codeOf(fresh.url) }), false, 'used');
  const st = (await root.get('/fees/telegram')).json().data;
  assert.deepEqual([st.linked, st.name, st.username], [true, 'Root Person', 'rootp']);
  // in the superadmin's log only
  assert.equal((await root.get('/logs/changes?action=fee.telegram_linked')).json().data[0].target, '5550001');
  assert.deepEqual((await adm.get('/logs/changes?action=fee.telegram_linked')).json().data, []);
});

test('the report goes out once a day from 09:00, survives a restart and is tried again after a failure', async (t) => {
  if (!dbOk) return t.skip();
  const before = sent().length;
  assert.equal(await P.feeTelegram.tick(at('2026-11-15', '08:59')), false, 'not before 09:00');
  assert.equal(await P.feeTelegram.tick(at('2026-11-15', '09:00')), true);
  assert.equal(sent().length, before + 1);
  const msg = sent().at(-1).params;
  assert.equal(msg.chat_id, '5550001');
  assert.equal(msg.text, await P.feeTelegram.message('2026-11-15'));
  assert.equal(await P.feeTelegram.tick(at('2026-11-15', '09:01')), false, 'once a day');
  // a restart the same day does not send it again
  const again = new FeeTelegram({ pool: P.pool, tables: P.tables, reports: P.reports, api: P.tgApi, botUsername: () => 'fee_test_bot', tzOffsetMinutes: tz, logger: { child: () => ({ info() {}, warn() {} }) } });
  assert.equal(await again.tick(at('2026-11-15', '18:00')), false);
  assert.equal((await root.get('/fees/telegram')).json().data.last_sent_day, '2026-11-15');
  // the next day fails once (bot blocked), is tried again 15 minutes later
  P.tgApi.fail = 'Forbidden: bot was blocked by the user';
  assert.equal(await again.tick(at('2026-11-16', '09:00')), false);
  P.tgApi.fail = null;
  assert.equal(await again.tick(at('2026-11-16', '09:10')), false, 'waits after a failure');
  assert.equal(await again.tick(at('2026-11-16', '09:16')), true);
  assert.equal(sent().length, before + 2);
});

test('the console sends the report now and unlinks the chat', async (t) => {
  if (!dbOk) return t.skip();
  const before = sent().length;
  assert.equal((await root.send('POST', '/fees/telegram/test')).statusCode, 200);
  assert.equal(sent().length, before + 1);
  assert.match(sent().at(-1).params.text, /^📊 ค่าธรรมเนียม\n/);
  P.tgApi.fail = 'Forbidden: bot was blocked by the user';
  const failed = await root.send('POST', '/fees/telegram/test');
  P.tgApi.fail = null;
  assert.deepEqual([failed.statusCode, failed.json().error], [409, 'telegram_failed']);
  assert.match(failed.json().message, /bot was blocked/);
  assert.deepEqual((await root.send('POST', '/fees/telegram/unlink')).json().data, { linked: false });
  assert.equal((await root.get('/fees/telegram')).json().data.linked, false);
  assert.equal(await P.feeTelegram.tick(at('2026-11-20', '09:00')), false, 'nothing linked, nothing sent');
  assert.equal((await root.get('/logs/changes?action=fee.telegram_unlinked')).json().data.length, 1);
  // no trace of any of it for platform staff
  assert.ok((await adm.get('/logs/requests?limit=500')).json().data.every((x) => !x.path.startsWith('/admin/api/fees')));
});
