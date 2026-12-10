import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramBotApi, TelegramBotCollector, chatIdHint } from '../src/telegram-bot.js';

const CHAT = -1001234567890;
const CHANNEL = -1009876543210;
const ABA_BOT = 777000;
const STAFF = 888000;
const TOKEN = '123456:SECRET-TOKEN';
const abaText = (id) => `$1.00 paid by A B (*001) on Nov 30, 05:02 PM via ABA PAY at SHOP. Trx. ID: ${id}, APV: 1.`;
// Woori Bank: its alert bot, two groups linked to Woori accounts, and its live alert format
const WOORI_BOT = 555000;
const WCHAT = -1004440001111;
const WCHAT2 = -1004440002222;
const wooriText = (id) => `USD 0.10 is paid via QR Scan by /A B/Wing Bank (Cambodia) Plc to TEST SHOP on 07-Dec-2026 at 20:26:23/FT2634100${id}`;
const WOORI_GREETING = 'Hello! This is Woori WON Bot by Woori Bank. Below is your Telegram Group ID. Your Telegram Group ID: -1004440002222';

let nextUpdateId = 500;
const upd = ({
  id, chat = CHAT, from = ABA_BOT, text = abaText(id), fwd = false, type = 'supergroup', joined = null,
  username = null, isBot = from === ABA_BOT || from === WOORI_BOT,
}) => ({
  update_id: nextUpdateId++,
  message: {
    message_id: id,
    date: 1796000000 + id,
    chat: { id: chat, type, title: 'BOU BIBI' },
    from: { id: from, is_bot: isBot, first_name: 'x', ...(username ? { username } : {}) },
    ...(text === null ? {} : { text }),
    ...(fwd ? { forward_origin: { type: 'user', date: 1, sender_user: { id: 5 } } } : {}),
    ...(joined ? { new_chat_members: joined.map((m) => (typeof m === 'object' ? { is_bot: true, first_name: 'b', ...m } : { id: m, is_bot: true, first_name: 'b' })) } : {}),
  },
});

/** Fake Bot API with real queue semantics: updates stay until confirmed by offset > update_id. */
/**
 * getMeFails: getMe answers 502 that many times first. pollErrors: what the first getUpdates calls answer instead
 * ({ status, description, retry_after } or 'network'). hangPolls: that many getUpdates calls (after pollErrors) never
 * answer until aborted.
 */
function fakeTelegram({
  updates = [], webhookUrl = '', memberStatus = 'administrator', unknownChats = [], events = [], getMeFails = 0, pollErrors = [], hangPolls = 0,
} = {}) {
  let pending = [...updates];
  const calls = [];
  let meFails = getMeFails;
  const errors = [...pollErrors];
  let hangs = hangPolls;
  const fetchImpl = async (url, init) => {
    const method = url.slice(url.lastIndexOf('/') + 1);
    const params = JSON.parse(init.body);
    calls.push({ method, params });
    const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
    const no = ({ status, description, retry_after: after }) => ({
      status, json: async () => ({ ok: false, error_code: status, description, ...(after != null ? { parameters: { retry_after: after } } : {}) }),
    });
    if (method === 'getMe' && meFails > 0) {
      meFails--;
      return no({ status: 502, description: 'Bad Gateway' });
    }
    if (method === 'getUpdates' && errors.length) {
      const e = errors.shift();
      if (e === 'network') throw new TypeError('fetch failed');
      return no(e);
    }
    if (method === 'getUpdates' && hangs > 0) {
      hangs--;
      events.push('hanging');
      await new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    switch (method) {
      case 'getMe': return ok({ id: 999, is_bot: true, username: 'shop_bot', can_read_all_group_messages: false });
      case 'getWebhookInfo': return ok({ url: webhookUrl, pending_update_count: pending.length });
      case 'setMySettings': return ok(true);
      case 'sendMessage': return ok({ message_id: 1 });
      case 'getChatMember':
        if (unknownChats.includes(String(params.chat_id))) {
          return { status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }) };
        }
        return ok({ status: memberStatus });
      case 'getUpdates': {
        events.push(`getUpdates:${params.offset ?? '-'}`);
        if (params.offset !== undefined) pending = pending.filter((u) => u.update_id >= params.offset);
        if (pending.length) return ok(pending.slice(0, 100));
        await delay(20, undefined, { signal: init.signal }); // idle long poll, abortable
        return ok([]);
      }
      default: return { status: 404, json: async () => ({ ok: false, error_code: 404, description: 'Not Found' }) };
    }
  };
  return { api: new TelegramBotApi(TOKEN, { fetchImpl }), calls, pending: () => pending };
}

function fakePipeline(events, { failOnceFor = [] } = {}) {
  const submitted = [];
  const failOnce = new Set(failOnceFor);
  return {
    submitted,
    async submit(m) {
      submitted.push(m);
      await delay(5);
      if (failOnce.delete(m.tgMessageId)) throw new Error('database down');
      events.push(`stored:${m.tgMessageId}`);
      return { status: 'inserted' };
    },
  };
}

function captureLogger() {
  const lines = [];
  const logger = {
    lines,
    child: () => logger,
    info: (...a) => lines.push(['info', ...a]),
    warn: (...a) => lines.push(['warn', ...a]),
    error: (...a) => lines.push(['error', ...a]),
  };
  return logger;
}

const until = async (cond, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await delay(10);
  }
};

/** Stand-in for MerchantService: which group belongs to which account (no bank = an ABA account, as before Woori). */
const WOORI_LINK = { merchantId: 3, khqrName: 'TEST SHOP', status: 'active', bank: 'WOORI', accountNumbers: ['11112222', '11113333'] };
function fakeMerchants(links = {
  [String(CHAT)]: { accountId: 7, merchantId: 3, khqrName: 'BOU BIBI', status: 'active' },
  [String(WCHAT)]: { accountId: 8, ...WOORI_LINK },
  [String(WCHAT2)]: { accountId: 12, ...WOORI_LINK },
}) {
  const calls = [];
  return {
    calls,
    links,
    async resolveChat(chatId) {
      return links[String(chatId)] ?? null;
    },
    async pairChat(code, { chatId, title }) {
      calls.push(['pair', code, chatId, title]);
      if (String(code).toUpperCase() === 'WOOR-2345') {
        links[chatId] = { accountId: 10, merchantId: 4, khqrName: 'TEST SHOP', status: 'waiting_aba', bank: 'WOORI', accountNumbers: ['11112222'] };
        return { id: 10, merchant_id: 4, bank: 'WOORI', label: 'Woori', khqr_name: 'TEST SHOP', aba_connected_at: null };
      }
      if (String(code).toUpperCase() !== 'ABCD-2345') throw Object.assign(new Error('รหัสไม่ถูกต้องหรือหมดอายุ'), { statusCode: 404 });
      links[chatId] = { accountId: 9, merchantId: 4, khqrName: 'SHOP TWO', status: 'waiting_aba' };
      return { id: 9, merchant_id: 4, label: 'Main', khqr_name: 'SHOP TWO', aba_connected_at: null };
    },
    async markAbaConnected(chatId) {
      calls.push(['connected', String(chatId)]);
      return true;
    },
    async touchNotification(accountId) {
      calls.push(['touch', accountId]);
    },
  };
}

const makeCollector = ({ tg, pipeline, logger = captureLogger(), senderIds = [String(ABA_BOT)], wooriSenderIds = [String(WOORI_BOT)], merchants = fakeMerchants(), timing }) =>
  new TelegramBotCollector({ config: { tg: { botToken: TOKEN, senderIds, wooriSenderIds } }, pipeline, merchants, logger, api: tg.api, timing });
const FAST = { firstBackoffMs: 20, maxBackoffMs: 50, identifyRetryMs: [200, 200] };
const replies = (tg) => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => [String(c.params.chat_id), c.params.text]);

test('ABA messages are stored for the account linked to the group; confirmed only after storing', async () => {
  const events = [];
  const updates = [
    upd({ id: 1 }),                      // genuine
    upd({ id: 2, from: STAFF }),         // staff typing a fake
    upd({ id: 3, fwd: true }),           // forwarded copy
    upd({ id: 5, text: null }),          // sticker / photo without caption
    upd({ id: 6, type: 'private', chat: ABA_BOT }), // private chat with the bot: never a payment source
    upd({ id: 7 }),                      // genuine
  ];
  const tg = fakeTelegram({ updates, events });
  const pipeline = fakePipeline(events);
  const merchants = fakeMerchants();
  const collector = makeCollector({ tg, pipeline, merchants });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();

  assert.deepEqual(pipeline.submitted.map((m) => m.tgMessageId), [1, 7]);
  assert.deepEqual(pipeline.submitted[0], {
    text: abaText(1), receivedAt: new Date((1796000000 + 1) * 1000), source: 'telegram_bot', tgChatId: String(CHAT), tgMessageId: 1,
    merchantId: 3, accountId: 7, expectedName: 'BOU BIBI', bank: 'ABA', expectedBank: 'ABA', expectedAccounts: null,
  });
  const confirm = events.findIndex((e) => /^getUpdates:\d+$/.test(e));
  assert.equal(events[confirm], `getUpdates:${updates.at(-1).update_id + 1}`);
  assert.ok(events.indexOf('stored:1') < confirm && events.indexOf('stored:7') < confirm, events.join(' '));
  assert.equal(collector.status().ignoredUntrusted, 2);
  assert.deepEqual(merchants.calls.filter(([k]) => k === 'connected'), [['connected', String(CHAT)]]); // first message proves the link
  assert.deepEqual(tg.calls.find((c) => c.method === 'setMySettings').params, { can_communicate_with_bots: true });
  assert.deepEqual(tg.calls.find((c) => c.method === 'getUpdates').params.allowed_updates, ['message', 'channel_post', 'my_chat_member']);
});

test('if storing fails, the update is not confirmed and is processed again (no loss)', async () => {
  const events = [];
  const tg = fakeTelegram({ updates: [upd({ id: 10 }), upd({ id: 11 })], events });
  const pipeline = fakePipeline(events, { failOnceFor: [10] });
  const collector = makeCollector({ tg, pipeline });
  await collector.start();
  await until(() => events.includes('stored:10'), 5000);
  await until(() => tg.pending().length === 0);
  await collector.stop();

  assert.deepEqual(pipeline.submitted.map((m) => m.tgMessageId), [10, 11, 10, 11]);
  assert.match(collector.status().lastError, /database down/);
});

test('a payment in a group that is not linked yet is kept as "unrouted" (no merchant, never matched)', async () => {
  const tg = fakeTelegram({ updates: [upd({ id: 20, chat: -100555 })] });
  const pipeline = fakePipeline([]);
  const logger = captureLogger();
  const collector = makeCollector({ tg, pipeline, logger });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.equal(pipeline.submitted.length, 1);
  assert.deepEqual([pipeline.submitted[0].merchantId, pipeline.submitted[0].accountId, pipeline.submitted[0].tgChatId], [null, null, '-100555']);
  assert.equal(collector.status().unrouted, 1);
  assert.ok(logger.lines.some(([lvl, , msg]) => lvl === 'warn' && /not linked/.test(msg)));
});

test('"/pair CODE" links the group; wrong codes get an error reply and are rate limited', async () => {
  const OTHER = -100777;
  const wrong = Array.from({ length: 11 }, (_, i) => upd({ id: 40 + i, chat: OTHER, from: STAFF, text: '/pair WRNG-0000' }));
  const tg = fakeTelegram({
    updates: [
      ...wrong,
      upd({ id: 30, chat: -100888, from: STAFF, text: '/pair@shop_bot abcd-2345' }),
      upd({ id: 31, chat: -100888, from: STAFF, text: 'hello /pair ABCD-2345' }), // not a command
      upd({ id: 32, chat: -100888, joined: [ABA_BOT], text: null }),          // ABA bot added -> connected
    ],
  });
  const merchants = fakeMerchants();
  const collector = makeCollector({ tg, pipeline: fakePipeline([]), merchants });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();

  const pairs = merchants.calls.filter(([k]) => k === 'pair');
  assert.equal(pairs.filter(([, , chat]) => chat === String(OTHER)).length, 10, 'the 11th attempt within an hour is refused without checking');
  assert.deepEqual(pairs.find(([, , chat]) => chat === '-100888'), ['pair', 'abcd-2345', '-100888', 'BOU BIBI']);
  const sent = replies(tg);
  assert.ok(sent.some(([chat, text]) => chat === '-100888' && /ผูกกลุ่มนี้กับบัญชี "Main" \(SHOP TWO\)/.test(text)));
  assert.ok(sent.some(([chat, text]) => chat === String(OTHER) && /บ่อยเกินไป/.test(text)));
  assert.ok(merchants.calls.some(([k, chat]) => k === 'connected' && chat === '-100888'));
  assert.ok(sent.some(([chat, text]) => chat === '-100888' && /เชื่อมแจ้งเตือน ABA/.test(text)));
});

test('channel posts are accepted when the channel itself is the trusted sender', async () => {
  const events = [];
  const post = {
    update_id: nextUpdateId++,
    channel_post: { message_id: 3, date: 1796000003, chat: { id: CHANNEL, type: 'channel' }, sender_chat: { id: CHANNEL }, text: abaText(3) },
  };
  const tg = fakeTelegram({ updates: [post], events });
  const pipeline = fakePipeline(events);
  const merchants = fakeMerchants({ [String(CHANNEL)]: { accountId: 1, merchantId: 1, khqrName: 'X', status: 'active' } });
  const collector = makeCollector({ tg, pipeline, senderIds: [String(CHANNEL)], merchants });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.deepEqual(pipeline.submitted.map((m) => [m.tgChatId, m.accountId]), [[String(CHANNEL), 1]]);
});

test('a bot with a webhook cannot long-poll: polling stops and says why, nothing crashes', async () => {
  const hooked = fakeTelegram({ webhookUrl: 'https://example.com/hook' });
  const collector = makeCollector({ tg: hooked, pipeline: fakePipeline([]) });
  await collector.start();
  await until(() => collector.status().fatal === 'webhook' && collector.status().polling === false);
  await collector.stop();
});

// ---------- a loop that cannot stall ----------

test('polling starts at once even when getMe keeps failing; getMe is retried', async () => {
  const events = [];
  const tg = fakeTelegram({ updates: [upd({ id: 70 })], events, getMeFails: 2 });
  const collector = makeCollector({ tg, pipeline: fakePipeline(events), timing: FAST });
  await collector.start();
  await until(() => events.includes('stored:70'));
  assert.equal(collector.status().bot, null, 'stored before the bot knew its own name');
  assert.equal(collector.botId, '123456', 'its id comes from the token until getMe answers');
  await until(() => collector.status().bot === 'shop_bot');
  assert.equal(collector.botId, 999);
  assert.equal(tg.calls.filter((c) => c.method === 'getMe').length, 3);
  assert.equal(collector.recentErrors().filter((e) => e.where === 'getMe').length, 2);
  await collector.stop();
});

test('retry_after from getUpdates is honoured and the error is recorded', async () => {
  const events = [];
  const tg = fakeTelegram({ updates: [upd({ id: 71 })], events, pollErrors: [{ status: 429, description: 'Too Many Requests: retry after 0', retry_after: 0 }] });
  const collector = makeCollector({ tg, pipeline: fakePipeline(events), timing: { ...FAST, firstBackoffMs: 60_000, maxBackoffMs: 60_000 } });
  await collector.start();
  await until(() => events.includes('stored:71'), 2000); // Telegram's 0 s wins over the 60 s backoff
  const e = collector.recentErrors().find((x) => x.where === 'getUpdates');
  assert.equal(e.code, 429);
  assert.match(e.error, /Too Many Requests/);
  await collector.stop();
});

test('reconnect ends a hanging poll and polls again without losing updates', async () => {
  const events = [];
  const tg = fakeTelegram({ updates: [upd({ id: 72 })], events, hangPolls: 1 });
  const pipeline = fakePipeline(events);
  const collector = makeCollector({ tg, pipeline, timing: FAST });
  await collector.start();
  await until(() => events.includes('hanging'));
  assert.equal(collector.status().phase, 'poll');
  collector.reconnect();
  await until(() => events.includes('stored:72'));
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.deepEqual(pipeline.submitted.map((m) => m.tgMessageId), [72]);
});

test('reconnect during the error backoff polls again at once', async () => {
  const events = [];
  const tg = fakeTelegram({ updates: [upd({ id: 73 })], events, pollErrors: ['network'] });
  const collector = makeCollector({ tg, pipeline: fakePipeline(events), timing: { ...FAST, firstBackoffMs: 60_000, maxBackoffMs: 60_000 } });
  await collector.start();
  await until(() => collector.status().phase === 'wait');
  assert.equal(collector.status().consecutiveErrors, 1);
  collector.reconnect();
  await until(() => events.includes('stored:73'), 1000);
  assert.equal(collector.status().consecutiveErrors, 0);
  await collector.stop();
});

test('a refused token stops polling and says so; reconnect tries again', async () => {
  const tg = fakeTelegram({ pollErrors: [{ status: 401, description: 'Unauthorized' }] });
  const collector = makeCollector({ tg, pipeline: fakePipeline([]), timing: FAST });
  await collector.start();
  await until(() => collector.status().fatal === 'unauthorized' && collector.status().polling === false);
  const polls = tg.calls.filter((c) => c.method === 'getUpdates').length;
  collector.reconnect();
  await until(() => tg.calls.filter((c) => c.method === 'getUpdates').length > polls);
  assert.equal(collector.status().fatal, null);
  await collector.stop();
});

test('the phase shows where the loop waits', async () => {
  const events = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const pipeline = {
    submitted: [],
    async submit(m) {
      this.submitted.push(m);
      await gate;
      events.push(`stored:${m.tgMessageId}`);
      return { status: 'inserted' };
    },
  };
  const tg = fakeTelegram({ updates: [upd({ id: 74 })], events });
  const collector = makeCollector({ tg, pipeline, timing: FAST });
  await collector.start();
  await until(() => collector.status().phase === 'store');
  assert.ok(Date.parse(collector.status().phaseSince) > 0);
  release();
  await until(() => events.includes('stored:74') && collector.status().phase === 'poll');
  assert.ok(Date.parse(collector.status().lastPollOkAt) > 0);
  await collector.stop();
});

test('network errors never leak the bot token', async () => {
  const api = new TelegramBotApi(TOKEN, {
    fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
  });
  await assert.rejects(api.call('getMe'), (err) => {
    assert.equal(err.message, 'getMe: fetch failed (ECONNREFUSED)');
    assert.ok(!err.message.includes('SECRET'));
    return true;
  });
  assert.equal(chatIdHint('1005555555555'), 'group ids are negative: did you mean -1005555555555?');
});

test('pairing failures and bot removal are logged', async () => {
  const records = [];
  const audit = {
    record: async (e) => {
      records.push(e);
      return null;
    },
  };
  const member = (status) => ({ user: { id: 999, is_bot: true, first_name: 'b' }, status });
  const tg = fakeTelegram({
    updates: [
      upd({ id: 60, chat: -100555, from: STAFF, text: '/pair@shop_bot WRNG-0000' }),
      {
        update_id: nextUpdateId++,
        my_chat_member: {
          chat: { id: -100555, type: 'supergroup', title: 'Gone' },
          from: { id: STAFF, is_bot: false, first_name: 'x' },
          date: 1796000100,
          old_chat_member: member('member'),
          new_chat_member: member('kicked'),
        },
      },
    ],
  });
  const collector = new TelegramBotCollector({
    config: { tg: { botToken: TOKEN, senderIds: [String(ABA_BOT)] } }, pipeline: fakePipeline([]), merchants: fakeMerchants(),
    logger: captureLogger(), api: tg.api, audit,
  });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.ok(records.some((r) => r.action === 'telegram.pairing_failed' && r.target === '-100555'), JSON.stringify(records));
  assert.ok(records.some((r) => r.action === 'telegram.bot_removed' && r.target === '-100555'), JSON.stringify(records));
});

test('the bot being blocked in a private chat is not logged', async () => {
  const records = [];
  const audit = { record: async (e) => { records.push(e); return null; } };
  const member = (status) => ({ user: { id: 999, is_bot: true, first_name: 'b' }, status });
  const tg = fakeTelegram({
    updates: [{
      update_id: nextUpdateId++,
      my_chat_member: {
        chat: { id: 4242, type: 'private', first_name: 'someone' }, from: { id: 4242, is_bot: false, first_name: 'someone' },
        date: 1796000200, old_chat_member: member('member'), new_chat_member: member('kicked'),
      },
    }],
  });
  const collector = new TelegramBotCollector({
    config: { tg: { botToken: TOKEN, senderIds: [String(ABA_BOT)] } }, pipeline: fakePipeline([]), merchants: fakeMerchants(),
    logger: captureLogger(), api: tg.api, audit,
  });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.deepEqual(records, []);
});

test('a private "/start CODE" links the superadmin\'s fee report chat; other private messages are ignored', async () => {
  const GOOD = 'GoodCode_0123456789abcdef';
  const linked = [];
  const privateLinks = {
    hour: 9,
    async linkChat({ chatId, code, name, username }) {
      linked.push([chatId, code, name, username]);
      return code === GOOD;
    },
  };
  const ME = 424242;
  const priv = (id, text) => ({
    update_id: nextUpdateId++,
    message: { message_id: id, date: 1796000000 + id, chat: { id: ME, type: 'private' }, from: { id: ME, is_bot: false, first_name: 'Root', last_name: 'P', username: 'rootp' }, text },
  });
  const tg = fakeTelegram({ updates: [priv(1, '/start'), priv(2, `/start ${GOOD}`), priv(3, '/start WrongCode_0123456789abcd'), priv(4, 'hello')] });
  const collector = new TelegramBotCollector({
    config: { tg: { botToken: TOKEN, senderIds: [String(ABA_BOT)] } }, pipeline: fakePipeline([]), merchants: fakeMerchants(), logger: captureLogger(), api: tg.api, privateLinks,
  });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.deepEqual(linked, [[String(ME), GOOD, 'Root P', 'rootp'], [String(ME), 'WrongCode_0123456789abcd', 'Root P', 'rootp']]);
  assert.deepEqual(replies(tg), [
    [String(ME), '✅ เชื่อมแล้ว บอทจะส่งรายงานค่าธรรมเนียมรายวันและรายเดือนให้ที่แชตนี้ทุกวันเวลา 09:00'],
    [String(ME), '❌ ลิงก์นี้หมดอายุหรือใช้ไปแล้ว สร้างลิงก์ใหม่ในหน้าค่าธรรมเนียมของ console'],
  ]);
});

// ---------- Woori Bank ----------

/** Runs the collector over the updates until Telegram has nothing left for it. */
async function run(updates, opts = {}) {
  const tg = fakeTelegram({ updates });
  const pipeline = fakePipeline([]);
  const merchants = opts.merchants ?? fakeMerchants();
  const logger = captureLogger();
  const collector = makeCollector({ tg, pipeline, merchants, logger, ...opts });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  return { tg, pipeline, merchants, logger, collector };
}
const warnings = (logger) => logger.lines.filter(([lvl]) => lvl === 'warn').map((l) => l.slice(1).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));

test('Woori alerts from the Woori bot go to the Woori account as WOORI', async () => {
  const { pipeline, merchants } = await run([upd({ id: 60, chat: WCHAT, from: WOORI_BOT, text: wooriText(60) })]);
  assert.equal(pipeline.submitted.length, 1);
  const m = pipeline.submitted[0];
  assert.deepEqual([m.bank, m.expectedBank, m.expectedAccounts, m.accountId, m.expectedName], ['WOORI', 'WOORI', ['11112222', '11113333'], 8, 'TEST SHOP']);
  assert.ok(merchants.calls.some(([k, chat]) => k === 'connected' && chat === String(WCHAT)));
});

test('until its id is pinned, the Woori bot is known by its username (and its id is logged once)', async () => {
  const { pipeline, logger } = await run([
    upd({ id: 61, chat: WCHAT, from: WOORI_BOT, username: 'woori_won_alert_bot', text: wooriText(61) }),
    upd({ id: 62, chat: WCHAT, from: WOORI_BOT, username: 'Woori_WON_Alert_bot', text: wooriText(62) }),
    upd({ id: 63, chat: WCHAT, from: 555001, username: 'Woori_WON_Alert_bot', isBot: false, text: wooriText(63) }), // a person: impossible name, still no
    upd({ id: 64, chat: WCHAT, from: 555002, username: 'Woori_WON_Alert_bot2', isBot: true, text: wooriText(64) }), // a bot with a near-miss name
  ], { wooriSenderIds: [] });
  assert.deepEqual(pipeline.submitted.map((m) => [m.tgMessageId, m.bank]), [[61, 'WOORI'], [62, 'WOORI']]);
  assert.equal(warnings(logger).filter((w) => w.includes('TG_WOORI_SENDER_IDS=555000')).length, 1);
});

test('pinned id: another bot using the Woori name is not trusted', async () => {
  const { pipeline, logger, collector } = await run([
    upd({ id: 65, chat: WCHAT, from: WOORI_BOT, username: 'Woori_WON_Alert_bot', text: wooriText(65) }),
  ], { wooriSenderIds: ['555001'] });
  assert.equal(pipeline.submitted.length, 0);
  assert.equal(collector.status().ignoredUntrusted, 1);
  assert.ok(warnings(logger).some((w) => /untrusted sender/.test(w)));
});

test('forwarded Woori alerts are ignored', async () => {
  const { pipeline } = await run([upd({ id: 66, chat: WCHAT, from: WOORI_BOT, fwd: true, text: wooriText(66) })]);
  assert.equal(pipeline.submitted.length, 0);
});

test('other bank\'s alert: passed on for flagging, and it does not connect the ABA account', async () => {
  const { pipeline, merchants } = await run([upd({ id: 67, chat: CHAT, from: WOORI_BOT, text: wooriText(67) })]);
  assert.deepEqual([pipeline.submitted[0].bank, pipeline.submitted[0].expectedBank, pipeline.submitted[0].accountId], ['WOORI', 'ABA', 7]);
  assert.equal(merchants.calls.filter(([k]) => k === 'connected' || k === 'touch').length, 0);
});

test('the Woori bot joining or greeting connects a Woori group; replies name the bank', async () => {
  const { tg, merchants } = await run([
    upd({ id: 68, chat: WCHAT, from: STAFF, joined: [{ id: WOORI_BOT, username: 'Woori_WON_Alert_bot' }], text: null }),
    upd({ id: 69, chat: WCHAT2, from: WOORI_BOT, text: WOORI_GREETING }),
    upd({ id: 70, chat: -100999, from: STAFF, text: '/pair WOOR-2345' }),
  ]);
  const connected = merchants.calls.filter(([k]) => k === 'connected').map(([, chat]) => chat);
  assert.ok(connected.includes(String(WCHAT)) && connected.includes(String(WCHAT2)), connected.join(' '));
  const sent = replies(tg);
  assert.ok(sent.some(([chat, text]) => chat === String(WCHAT) && /เชื่อมแจ้งเตือน Woori กับกลุ่มนี้แล้ว/.test(text)), JSON.stringify(sent));
  assert.ok(sent.some(([chat, text]) => chat === '-100999' && /@Woori_WON_Alert_bot/.test(text) && /Woori WON Alert/.test(text)), JSON.stringify(sent));
});

test('the Woori bot joining an ABA account\'s group does not connect that account', async () => {
  const { merchants } = await run([upd({ id: 72, chat: CHAT, from: STAFF, joined: [{ id: WOORI_BOT, username: 'Woori_WON_Alert_bot' }], text: null })]);
  assert.equal(merchants.calls.filter(([k]) => k === 'connected').length, 0);
});

test('the ABA bot posting in a Woori account\'s group is passed on for flagging and does not connect it', async () => {
  const { pipeline, merchants } = await run([upd({ id: 73, chat: WCHAT })]);
  assert.deepEqual([pipeline.submitted[0].bank, pipeline.submitted[0].expectedBank, pipeline.submitted[0].accountId], ['ABA', 'WOORI', 8]);
  assert.equal(merchants.calls.filter(([k]) => k === 'connected' || k === 'touch').length, 0);
});

test('a group linked to another account while running connects that account when its bank bot posts', async () => {
  const merchants = fakeMerchants();
  const aba = merchants.links[String(CHAT)];
  let lookups = 0; // the group belongs to the ABA account for the first message, then to a Woori account
  merchants.resolveChat = async (chatId) => (String(chatId) === String(CHAT)
    ? (lookups++ === 0 ? aba : { accountId: 13, ...WOORI_LINK })
    : merchants.links[String(chatId)] ?? null);
  await run([upd({ id: 74, chat: CHAT }), upd({ id: 75, chat: CHAT, from: WOORI_BOT, text: wooriText(75) })], { merchants });
  assert.equal(merchants.calls.filter(([k, chat]) => k === 'connected' && chat === String(CHAT)).length, 2);
});

test('a storing error that lands after reconnect is still recorded; the update is stored on the next try', async () => {
  const events = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const pipeline = {
    submitted: [],
    async submit(m) {
      this.submitted.push(m);
      if (first) {
        first = false;
        await gate;
        throw new Error('database down');
      }
      events.push(`stored:${m.tgMessageId}`);
      return { status: 'inserted' };
    },
  };
  const tg = fakeTelegram({ updates: [upd({ id: 75 })], events });
  const collector = makeCollector({ tg, pipeline, timing: FAST });
  await collector.start();
  await until(() => collector.status().phase === 'store');
  collector.reconnect();
  assert.ok(Date.parse(collector.status().reconnectedAt) > 0, 'the reconnect time is kept');
  release();
  await until(() => events.includes('stored:75'));
  const e = collector.recentErrors().find((x) => x.where === 'store');
  assert.ok(e, JSON.stringify(collector.recentErrors()));
  assert.match(e.error, /database down/);
  await collector.stop();
});
