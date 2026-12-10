// Telegram outbox: every notice the platform sends is a row in MariaDB, sent by a pump that merges a group's
// waiting "paid" notices, paces each group and never sleeps on an error. Against the MariaDB in .env, throw-away tables.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';

const { config, tableNames } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { migrate } = await import('../src/schema.js');
const { TelegramOutbox, MAX_TEXT } = await import('../src/tg-outbox.js');

const silent = pino({ level: 'silent' });
const T = tableNames(`zzob_${process.pid}_`);
const A = '-1001000000001';
const B = '-1001000000002';
let pool;
let dbOk = true;

before(async () => {
  pool = createPool({ ...config.db, poolSize: 6 });
  try {
    await migrate(pool, T);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
  }
});

after(async () => {
  if (dbOk) await pool.query(`DROP TABLE IF EXISTS ${Object.values(T).join(', ')}`);
  await pool.end();
});

beforeEach(async () => {
  if (dbOk) await pool.query(`DELETE FROM ${T.tgOutbox}`);
});

/** Fake Bot API: records every call; `fail(method, params)` may return an error to throw. */
function fakeApi({ fail = () => null } = {}) {
  const calls = [];
  let n = 100;
  return {
    calls,
    sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params),
    async call(method, params) {
      calls.push({ method, params });
      const err = fail(method, params);
      if (err) throw err;
      if (method === 'getChatMember') return { status: 'administrator' };
      return { message_id: ++n };
    },
  };
}

const render = { paid: (bodies) => bodies.map((b) => b.order_ref).join(',') };
const make = (api, settings = {}, extra = {}) => new TelegramOutbox({
  pool, tables: T, api, logger: silent, render, settings: { chatGapMs: 0, ...settings }, ...extra,
});
const rows = () => pool.query(`SELECT * FROM ${T.tgOutbox} ORDER BY id`);

test('a notice is sent at once and marked sent with its Telegram message id', async () => {
  const api = fakeApi();
  const o = make(api);
  const id = await o.add({ chatId: A, kind: 'text', body: 'hello' });
  assert.ok(id > 0);
  assert.equal(await o.runOnce(), 1);
  assert.deepEqual(api.sent().map((p) => [String(p.chat_id), p.text]), [[A, 'hello']]);
  const [r] = await rows();
  assert.equal(r.status, 'sent');
  assert.ok(r.sent_at);
  assert.equal(Number(r.tg_message_id), 101);
});

test('waiting paid notices of one group go out as one message; another group gets its own', async () => {
  const api = fakeApi();
  const o = make(api);
  for (const ref of ['#1', '#2', '#3']) await o.add({ chatId: A, kind: 'paid', body: { order_ref: ref } });
  await o.add({ chatId: B, kind: 'paid', body: { order_ref: '#4' } });
  assert.equal(await o.runOnce(), 2);
  const byChat = Object.fromEntries(api.sent().map((p) => [String(p.chat_id), p.text]));
  assert.deepEqual(byChat, { [A]: '#1,#2,#3', [B]: '#4' });
  assert.deepEqual((await rows()).map((r) => r.status), ['sent', 'sent', 'sent', 'sent']);
});

test('a text row is sent alone, after the merged paid notices of its group', async () => {
  const api = fakeApi();
  const o = make(api);
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#1' } });
  await o.add({ chatId: A, kind: 'text', body: 'review' });
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#2' } });
  await o.runOnce();
  await o.runOnce();
  assert.deepEqual(api.sent().map((p) => p.text), ['#1,#2', 'review']);
});

test('notices survive a restart: a new outbox sends what the old one had queued', async () => {
  await make(fakeApi()).add({ chatId: A, kind: 'text', body: 'queued before the restart' });
  const api = fakeApi();
  assert.equal(await make(api).runOnce(), 1);
  assert.deepEqual(api.sent().map((p) => p.text), ['queued before the restart']);
});

test('two senders never send the same notice twice', async () => {
  const seed = make(fakeApi());
  for (let i = 0; i < 20; i++) await seed.add({ chatId: `-10010000001${String(i).padStart(2, '0')}`, kind: 'text', body: `n${i}` });
  const api = fakeApi();
  await Promise.all([make(api).runOnce(), make(api).runOnce()]);
  const texts = api.sent().map((p) => p.text).sort();
  assert.deepEqual(texts, Array.from({ length: 20 }, (_, i) => `n${i}`).sort());
});

test('a text longer than Telegram allows is cut, not rejected', async () => {
  const api = fakeApi();
  const o = make(api);
  await o.add({ chatId: A, kind: 'text', body: 'x'.repeat(5000) });
  await o.runOnce();
  const [p] = api.sent();
  assert.ok(p.text.length <= MAX_TEXT && MAX_TEXT === 4000);
  assert.ok(p.text.endsWith('…'));
});

test('adding while the database is down logs and returns null', async () => {
  const lines = [];
  const logger = { child: () => logger, info() {}, warn: (...a) => lines.push(a), error: (...a) => lines.push(a) };
  const down = { query: async () => { throw new Error('pool down'); } };
  const o = new TelegramOutbox({ pool: down, tables: T, api: fakeApi(), logger, render });
  assert.equal(await o.add({ chatId: A, kind: 'text', body: 'lost?' }), null);
  assert.equal(lines.length, 1);
});

// ---------- failures, pacing, expiry ----------

const { classifyTelegramError } = await import('../src/tg-outbox.js');
const tgErr = (code, description, retryAfter) => Object.assign(new Error(`sendMessage: ${description}`), { code, retryAfter });
/** Seconds from the database's now until a row is due again. */
const waitOf = async (id) => Number((await pool.query(
  `SELECT TIMESTAMPDIFF(MICROSECOND, NOW(3), next_at) / 1000000 AS s FROM ${T.tgOutbox} WHERE id = ?`, [id]))[0].s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('classifyTelegramError sorts Telegram\'s answers', () => {
  assert.deepEqual(classifyTelegramError(tgErr(429, 'Too Many Requests: retry after 30', 30)), { kind: 'rate_limited', retryAfterSec: 30 });
  assert.deepEqual(classifyTelegramError(tgErr(429, 'Too Many Requests')), { kind: 'rate_limited', retryAfterSec: 5 });
  assert.equal(classifyTelegramError(tgErr(403, 'Forbidden: bot was kicked from the supergroup chat')).kind, 'chat_blocked');
  for (const d of ['Bad Request: chat not found', 'Bad Request: not enough rights to send text messages to the chat',
    'Bad Request: group chat was upgraded to a supergroup chat']) {
    assert.equal(classifyTelegramError(tgErr(400, d)).kind, 'chat_blocked', d);
  }
  assert.equal(classifyTelegramError(tgErr(400, 'Bad Request: message text is empty')).kind, 'bad_request');
  assert.equal(classifyTelegramError(tgErr(401, 'Unauthorized')).kind, 'unauthorized');
  assert.equal(classifyTelegramError(new Error('sendMessage: timed out')).kind, 'transient');
  assert.equal(classifyTelegramError(tgErr(502, 'Bad Gateway')).kind, 'transient');
});

test('Telegram 429: the group waits retry_after, its notices stay queued, other groups keep sending', async () => {
  const api = fakeApi({ fail: (m, p) => (m === 'sendMessage' && String(p.chat_id) === A ? tgErr(429, 'Too Many Requests: retry after 30', 30) : null) });
  const o = make(api);
  const a = await o.add({ chatId: A, kind: 'text', body: 'a' });
  await o.add({ chatId: B, kind: 'text', body: 'b' });
  await o.runOnce();
  const [ra, rb] = await rows();
  assert.equal(ra.status, 'pending');
  assert.match(ra.last_error, /Too Many Requests/);
  const wait = await waitOf(a);
  assert.ok(wait > 29 && wait <= 31.5, `waits ${wait}s`);
  assert.equal(rb.status, 'sent');
  // the group's wait is kept in memory too: due again in the database, still not sent
  await pool.query(`UPDATE ${T.tgOutbox} SET next_at = NOW(3)`);
  const calls = api.calls.length;
  await o.runOnce();
  assert.equal(api.calls.length, calls);
});

test('network errors are retried later; nothing is lost', async () => {
  let failOnce = true;
  const api = fakeApi({ fail: (m) => (m === 'sendMessage' && failOnce ? ((failOnce = false), new Error('sendMessage: timed out')) : null) });
  const o = make(api, { backoffSec: [0] });
  const id = await o.add({ chatId: A, kind: 'text', body: 'retry me' });
  await o.runOnce();
  let [r] = await rows();
  assert.equal(r.status, 'pending');
  assert.equal(r.attempts, 1);
  assert.match(r.last_error, /timed out/);
  await o.runOnce();
  [r] = await rows();
  assert.equal(r.status, 'sent');
  assert.deepEqual(api.sent().map((p) => p.text), ['retry me', 'retry me']);
  // the default schedule starts at 2 s
  const slow = make(fakeApi({ fail: () => new Error('sendMessage: timed out') }));
  const id2 = await slow.add({ chatId: B, kind: 'text', body: 'later' });
  await slow.runOnce();
  assert.ok((await waitOf(id2)) > 1.5);
  assert.ok(id > 0);
});

test('a group the bot cannot post in is paused, the error shows up, other groups go on', async () => {
  const api = fakeApi({ fail: (m, p) => (String(p.chat_id) === A ? tgErr(403, 'Forbidden: bot was kicked from the supergroup chat') : null) });
  const o = make(api);
  const a = await o.add({ chatId: A, kind: 'text', body: 'a' });
  await o.add({ chatId: B, kind: 'text', body: 'b' });
  await o.runOnce();
  const [ra, rb] = await rows();
  assert.equal(ra.status, 'pending');
  assert.ok((await waitOf(a)) > 295);
  assert.equal(rb.status, 'sent');
  const [e] = o.recentErrors();
  assert.equal(e.kind, 'chat_blocked');
  assert.equal(e.chat_id, A);
  assert.match(e.error, /kicked/);
});

test('a group upgraded to a supergroup waits and says why; other groups are not held up', async () => {
  const api = fakeApi({ fail: (m, p) => (String(p.chat_id) === A ? tgErr(400, 'Bad Request: group chat was upgraded to a supergroup chat') : null) });
  const o = make(api);
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#1' } });
  await o.add({ chatId: B, kind: 'paid', body: { order_ref: '#2' } });
  await o.runOnce();
  assert.deepEqual((await rows()).map((r) => r.status), ['pending', 'sent']);
  assert.match(o.recentErrors()[0].error, /upgraded to a supergroup/);
});

test('a bad request fails only that message', async () => {
  const api = fakeApi({ fail: (m, p) => (p.text === 'bad' ? tgErr(400, 'Bad Request: message text is empty') : null) });
  const o = make(api);
  await o.add({ chatId: A, kind: 'text', body: 'bad' });
  await o.add({ chatId: A, kind: 'text', body: 'good' });
  await o.runOnce();
  await o.runOnce();
  assert.deepEqual((await rows()).map((r) => r.status), ['failed', 'sent']);
});

test('a revoked bot token pauses all sending', async () => {
  const api = fakeApi({ fail: () => tgErr(401, 'Unauthorized') });
  const o = make(api, { concurrency: 1 });
  await o.add({ chatId: A, kind: 'text', body: 'a' });
  await o.add({ chatId: B, kind: 'text', body: 'b' });
  await o.runOnce();
  assert.equal(api.sent().length, 1, 'the second group is not tried once the token is refused');
  await pool.query(`UPDATE ${T.tgOutbox} SET next_at = NOW(3)`);
  await o.runOnce();
  assert.equal(api.sent().length, 1);
});

test('a busy group gets at most one message per gap; what waited goes out merged', async () => {
  const api = fakeApi();
  let clock = 1_000_000; // the outbox's own clock: how slow the database is does not matter
  const o = make(api, { chatGapMs: 400 }, { now: () => clock });
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#1' } });
  assert.equal(await o.runOnce(), 1);
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#2' } });
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#3' } });
  clock += 399;
  assert.equal(await o.runOnce(), 0);
  clock += 1;
  assert.equal(await o.runOnce(), 1);
  assert.deepEqual(api.sent().map((p) => p.text), ['#1', '#2,#3']);
});

test('sending is capped per second across groups', async () => {
  const api = fakeApi();
  let clock = 1_000_000;
  const o = make(api, { perSecond: 5 }, { now: () => clock });
  for (let i = 0; i < 12; i++) await o.add({ chatId: `-10010000002${String(i).padStart(2, '0')}`, kind: 'text', body: `g${i}` });
  assert.equal(await o.runOnce(), 5);
  clock += 999;
  assert.equal(await o.runOnce(), 0);
  clock += 1;
  assert.equal(await o.runOnce(), 5);
});

test('notices older than the max age expire instead of being sent', async () => {
  const api = fakeApi();
  const o = make(api);
  const id = await o.add({ chatId: A, kind: 'text', body: 'old' });
  await pool.query(`UPDATE ${T.tgOutbox} SET created_at = NOW(3) - INTERVAL 25 HOUR WHERE id = ?`, [id]);
  await o.runOnce();
  assert.equal((await rows())[0].status, 'expired');
  assert.equal(api.sent().length, 0);
});

test('finished notices are deleted after keepDays; waiting ones are kept', async () => {
  const o = make(fakeApi(), { maxAgeHours: 24 * 30 });
  const done = await o.add({ chatId: A, kind: 'text', body: 'done' });
  const waiting = await o.add({ chatId: B, kind: 'text', body: 'waiting' });
  await pool.query(`UPDATE ${T.tgOutbox} SET status = 'sent', created_at = NOW(3) - INTERVAL 15 DAY WHERE id = ?`, [done]);
  await pool.query(`UPDATE ${T.tgOutbox} SET created_at = NOW(3) - INTERVAL 15 DAY, next_at = NOW(3) + INTERVAL 1 HOUR WHERE id = ?`, [waiting]);
  await o.runOnce();
  assert.deepEqual((await rows()).map((r) => Number(r.id)), [waiting]);
});

// ---------- status and the superadmin's actions ----------

test('status counts waiting, failed and sent notices per group', async () => {
  const api = fakeApi({ fail: (m, p) => (p.text === 'bad' ? tgErr(400, 'Bad Request: message text is empty') : null) });
  const o = make(api);
  await o.add({ chatId: A, kind: 'text', body: 'ok' });
  await o.add({ chatId: A, kind: 'text', body: 'bad' });
  const later = await o.add({ chatId: B, kind: 'text', body: 'later' });
  await pool.query(`UPDATE ${T.tgOutbox} SET next_at = NOW(3) + INTERVAL 1 HOUR WHERE id = ?`, [later]);
  await o.runOnce();
  await o.runOnce();
  const s = await o.status();
  assert.equal(s.running, false);
  assert.equal(s.pending, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.sent_last_hour, 1);
  assert.ok(Date.parse(s.oldest_pending_at) > 0);
  assert.ok(Date.parse(s.last_sent_at) > 0);
  const a = s.chats.find((c) => c.chat_id === A);
  const b = s.chats.find((c) => c.chat_id === B);
  assert.equal(a.pending, 0);
  assert.ok(Date.parse(a.last_sent_at) > 0);
  assert.match(a.last_error, /message text is empty/);
  assert.equal(b.pending, 1);
  assert.equal(b.last_sent_at, null);
});

test('retry sends failed and waiting notices now; a Telegram 429 wait still holds', async () => {
  const api = fakeApi();
  const o = make(api);
  const failed = await o.add({ chatId: A, kind: 'text', body: 'was failed' });
  const waiting = await o.add({ chatId: B, kind: 'text', body: 'waits an hour' });
  await pool.query(`UPDATE ${T.tgOutbox} SET status = 'failed' WHERE id = ?`, [failed]);
  await pool.query(`UPDATE ${T.tgOutbox} SET next_at = NOW(3) + INTERVAL 1 HOUR WHERE id = ?`, [waiting]);
  assert.equal(await o.retry(), 2);
  assert.equal(await o.runOnce(), 2);

  // the group was paused (bot kicked) and the superadmin fixed it: retry tries at once
  const kicked = fakeApi({ fail: () => tgErr(403, 'Forbidden: bot was kicked from the supergroup chat') });
  const k = make(kicked);
  await k.add({ chatId: A, kind: 'text', body: 'x' });
  await k.runOnce();
  assert.equal(await k.retry({ chatId: A }), 1);
  const tried = kicked.calls.length;
  await k.runOnce();
  assert.equal(kicked.calls.length, tried + 1);

  // Telegram said wait: due again in the database, but not sent before Telegram's time
  const limited = fakeApi({ fail: () => tgErr(429, 'Too Many Requests: retry after 600', 600) });
  const l = make(limited);
  await l.add({ chatId: B, kind: 'text', body: 'y' });
  await l.runOnce();
  assert.equal(await l.retry({ chatId: B }), 1);
  const calls = limited.calls.length;
  await l.runOnce();
  assert.equal(limited.calls.length, calls);
});

test('drop discards waiting notices of one group only', async () => {
  const o = make(fakeApi());
  await o.add({ chatId: A, kind: 'text', body: 'a1' });
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: '#1' } });
  await o.add({ chatId: B, kind: 'text', body: 'b1' });
  assert.equal(await o.drop({ chatId: A }), 2);
  assert.deepEqual((await rows()).map((r) => r.status), ['dropped', 'dropped', 'pending']);
  assert.equal(await o.drop(), 1);
  assert.deepEqual((await rows()).map((r) => r.status), ['dropped', 'dropped', 'dropped']);
});

test('test reports the bot\'s membership and sends a test message', async () => {
  const api = fakeApi();
  const r = await make(api).test(A, { botId: 999 });
  assert.deepEqual(r.member, { status: 'administrator', can_send: true });
  assert.equal(r.send.ok, true);
  assert.ok(r.send.message_id);
  const ask = api.calls.find((c) => c.method === 'getChatMember');
  assert.deepEqual([String(ask.params.chat_id), ask.params.user_id], [A, 999]);
  assert.equal((await rows()).length, 0, 'a test message is not queued');

  const gone = fakeApi({ fail: () => tgErr(400, 'Bad Request: chat not found') });
  const r2 = await make(gone).test(B, { botId: 999 });
  assert.match(r2.member.error, /chat not found/);
  assert.equal(r2.send.ok, false);
  assert.equal(r2.send.kind, 'chat_blocked');
  assert.match(r2.send.error, /chat not found/);
});

// ---------- follow-ups ----------

test('a notice that cannot be turned into text fails at once; other groups still go out', async () => {
  const api = fakeApi();
  const o = make(api, {}, {
    render: { paid: (bodies) => { if (bodies.some((b) => b.order_ref === 'boom')) throw new Error('bad body'); return 'fine'; } },
  });
  await o.add({ chatId: A, kind: 'paid', body: { order_ref: 'boom' } });
  await o.add({ chatId: B, kind: 'text', body: 'b' });
  await o.runOnce();
  const [ra, rb] = await rows();
  assert.equal(ra.status, 'failed');
  assert.match(ra.last_error, /bad body/);
  assert.equal(rb.status, 'sent');
  assert.equal(o.recentErrors()[0].kind, 'bad_request');
  await pool.query(`UPDATE ${T.tgOutbox} SET next_at = NOW(3)`);
  await o.runOnce();
  assert.deepEqual(api.sent().map((p) => p.text), ['b'], 'never tried again');
});

test('a send slot is given back when another sender took the rows first', async () => {
  // a pool that lets "another sender" drop the rows just before this one claims them
  let raced = false;
  const racing = {
    query: async (sql, params) => {
      if (!raced && /SET claim_token = \?/.test(sql)) {
        raced = true;
        await pool.query(`UPDATE ${T.tgOutbox} SET status = 'dropped' WHERE status = 'pending'`);
      }
      return pool.query(sql, params);
    },
  };
  const api = fakeApi();
  const o = new TelegramOutbox({ pool: racing, tables: T, api, logger: silent, render, settings: { chatGapMs: 0, perSecond: 1 } });
  await o.add({ chatId: A, kind: 'text', body: 'taken by the other sender' });
  assert.equal(await o.runOnce(), 0);
  await o.add({ chatId: B, kind: 'text', body: 'b' });
  assert.equal(await o.runOnce(), 1, 'the second is sent in the same second');
  assert.deepEqual(api.sent().map((p) => p.text), ['b']);
});
