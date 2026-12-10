// The platform bot's health and the superadmin's recovery actions: GET /admin/api/system, POST
// /admin/api/system/telegram/*, GET /health/telegram. Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { telegramHealth } = await import('../src/tg-panel.js');
const { startPlatform, SHOP_QR_USD } = await import('./helpers/platform.js');
const { totpAt } = await import('../src/security.js');

// ---------- health (pure) ----------

const T0 = Date.parse('2026-12-10T08:00:00Z');
const at = (ms) => new Date(T0 + ms).toISOString();
const bot = (over = {}) => ({ polling: true, phase: 'poll', startedAt: at(-600_000), lastPollOkAt: at(-5_000), fatal: null, ...over });
const notices = (over = {}) => ({ pending: 0, oldest_pending_at: null, ...over });

test('health: reading and sending, each with its own reason', () => {
  assert.deepEqual(telegramHealth({ bot: bot(), notices: notices(), now: T0 }), { ok: true, reading: 'ok', sending: 'ok' });
  assert.equal(telegramHealth({ bot: bot({ startedAt: at(-10_000), lastPollOkAt: null }), notices: notices(), now: T0 }).reading, 'starting');
  assert.deepEqual(telegramHealth({ bot: bot({ lastPollOkAt: at(-91_000) }), notices: notices(), now: T0 }), { ok: false, reading: 'stuck', sending: 'ok' });
  assert.equal(telegramHealth({ bot: bot({ startedAt: at(-200_000), lastPollOkAt: null }), notices: notices(), now: T0 }).reading, 'stuck');
  assert.deepEqual(telegramHealth({ bot: bot({ fatal: 'webhook', polling: false, phase: 'stopped' }), notices: notices(), now: T0 }),
    { ok: false, reading: 'stopped', sending: 'ok' });
  assert.deepEqual(telegramHealth({ bot: bot(), notices: notices({ pending: 2, oldest_pending_at: at(-10_000) }), now: T0 }),
    { ok: true, reading: 'ok', sending: 'waiting' });
  assert.deepEqual(telegramHealth({ bot: bot(), notices: notices({ pending: 2, oldest_pending_at: at(-121_000) }), now: T0 }),
    { ok: false, reading: 'ok', sending: 'stuck' });
  assert.deepEqual(telegramHealth({ bot: null, notices: null, now: T0 }), { ok: false, reading: 'off', sending: 'off' });
});

test('health: right after a reconnect the bot is connecting, not stuck', () => {
  const stale = { lastPollOkAt: at(-600_000), startedAt: at(-3_600_000) };
  assert.equal(telegramHealth({ bot: bot({ ...stale, reconnectedAt: at(-5_000) }), notices: notices(), now: T0 }).reading, 'starting');
  assert.equal(telegramHealth({ bot: bot({ ...stale, reconnectedAt: at(-91_000) }), notices: notices(), now: T0 }).reading, 'stuck');
  assert.equal(telegramHealth({ bot: bot({ lastPollOkAt: at(-2_000), reconnectedAt: at(-5_000) }), notices: notices(), now: T0 }).reading, 'ok');
});

// ---------- console API ----------

let P;
let A;
let root;
let dbOk = true;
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
    P = await startPlatform(`zztp_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
    return;
  }
  const m = await P.merchant('Shop A', 'shop-a');
  A = { m, acct: await P.account(m.id, SHOP_QR_USD) };
  const su = await P.ensureSuperadmin();
  const first = await P.session(su.email, 'Root-password-123');
  const secret = (await first.send('POST', '/me/totp/setup')).json().secret;
  await first.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  root = await P.session(su.email, 'Root-password-123', { totpCode: await codeFor(secret) });
});

after(async () => {
  if (dbOk) await P.close();
});

const outboxRows = () => P.pool.query(`SELECT * FROM ${P.tables.tgOutbox} ORDER BY id`);
const audits = (action) => P.pool.query(`SELECT * FROM ${P.tables.audit} WHERE action = ? ORDER BY id`, [action]);

test('the System page shows the bot, waiting notices and every linked group', async (t) => {
  if (!dbOk) return t.skip();
  await P.outbox.add({ chatId: A.acct.chatId, merchantId: A.m.id, kind: 'text', body: 'waiting' });
  const r = await root.get('/system');
  assert.equal(r.statusCode, 200, r.body);
  const tg = r.json().telegram;
  assert.equal(tg.enabled, true);
  assert.equal(tg.bot.bot, 'test_bot');
  assert.deepEqual(tg.health, { ok: true, reading: 'ok', sending: 'waiting' });
  assert.equal(tg.notices.pending, 1);
  const group = tg.groups.find((g) => g.chat_id === String(A.acct.chatId));
  assert.equal(group.merchant_name, 'Shop A');
  assert.equal(group.label, 'Main');
  assert.equal(group.bank, 'ABA');
  assert.equal(group.notices.pending, 1);
  assert.ok(tg.groups.some((g) => g.platform === true && g.chat_id === '-1009999'), 'the platform chat is listed too');
});

test('only the superadmin can act; every action is logged', async (t) => {
  if (!dbOk) return t.skip();
  const staffReq = await root.send('POST', '/platform-users', {
    email: 'watch@platform.test', name: 'watch', role: 'platform_custom', permissions: ['platform.system.view'],
  });
  assert.equal(staffReq.statusCode, 201, staffReq.body);
  const s = await P.session('watch@platform.test', staffReq.json().temporary_password, { newPassword: 'Staff-password-123' });
  const secret = (await s.send('POST', '/me/totp/setup')).json().secret;
  await s.send('POST', '/me/totp/enable', { code: await codeFor(secret) });
  const staff = await P.session('watch@platform.test', 'Staff-password-123', { totpCode: await codeFor(secret) });
  assert.equal((await staff.get('/system')).statusCode, 200);
  for (const path of ['reconnect', 'retry', 'drop']) assert.equal((await staff.send('POST', `/system/telegram/${path}`, {})).statusCode, 403, path);
  assert.equal((await staff.send('POST', '/system/telegram/test', { chat_id: String(A.acct.chatId) })).statusCode, 403);

  const chat = String(A.acct.chatId);
  await P.pool.query(`DELETE FROM ${P.tables.tgOutbox}`);
  const failed = await P.outbox.add({ chatId: chat, kind: 'text', body: 'failed once' });
  await P.pool.query(`UPDATE ${P.tables.tgOutbox} SET status = 'failed' WHERE id = ?`, [failed]);

  const rec = await root.send('POST', '/system/telegram/reconnect', {});
  assert.equal(rec.statusCode, 200, rec.body);
  assert.equal(P.bot.reconnects, 1);
  assert.equal(rec.json().data.retried, 1, 'reconnect also sends what was waiting or failed');
  assert.equal((await audits('system.bot_reconnect')).length, 1);

  await P.outbox.add({ chatId: chat, kind: 'text', body: 'one more' });
  const retry = await root.send('POST', '/system/telegram/retry', { chat_id: chat });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().data.rows, 2);
  assert.equal((await audits('system.notices_retry'))[0].target, chat);

  const drop = await root.send('POST', '/system/telegram/drop', { chat_id: chat });
  assert.equal(drop.json().data.rows, 2);
  assert.deepEqual((await outboxRows()).map((r) => r.status), ['dropped', 'dropped']);
  assert.equal((await audits('system.notices_dropped')).length, 1);

  const probe = await root.send('POST', '/system/telegram/test', { chat_id: chat });
  assert.equal(probe.statusCode, 200, probe.body);
  assert.deepEqual(probe.json().data.member, { status: 'administrator', can_send: true });
  assert.equal(probe.json().data.send.ok, true);
  assert.ok(P.tgSent.some((m) => m.method === 'getChatMember' && m.params.user_id === 4242));
  assert.equal((await audits('system.bot_test')).length, 1);

  assert.equal((await root.send('POST', '/system/telegram/test', { chat_id: 'abc' })).statusCode, 400);
  assert.equal((await root.send('POST', '/system/telegram/test', {})).statusCode, 400);
});

test('/health/telegram answers 503 once a notice has waited more than two minutes', async (t) => {
  if (!dbOk) return t.skip();
  await P.pool.query(`DELETE FROM ${P.tables.tgOutbox}`);
  const ok = await P.app.inject({ method: 'GET', url: '/health/telegram' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), { ok: true, reading: 'ok', sending: 'ok' });
  const id = await P.outbox.add({ chatId: String(A.acct.chatId), kind: 'text', body: 'stuck' });
  await P.pool.query(`UPDATE ${P.tables.tgOutbox} SET created_at = NOW(3) - INTERVAL 3 MINUTE WHERE id = ?`, [id]);
  const bad = await P.app.inject({ method: 'GET', url: '/health/telegram' });
  assert.equal(bad.statusCode, 503);
  assert.deepEqual(bad.json(), { ok: false, reading: 'ok', sending: 'stuck' });
  assert.equal(bad.headers['cache-control'], 'no-store');
});
