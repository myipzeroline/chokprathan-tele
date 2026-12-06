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

let nextUpdateId = 500;
const upd = ({ id, chat = CHAT, from = ABA_BOT, text = abaText(id), fwd = false, type = 'supergroup', joined = null }) => ({
  update_id: nextUpdateId++,
  message: {
    message_id: id,
    date: 1796000000 + id,
    chat: { id: chat, type, title: 'BOU BIBI' },
    from: { id: from, is_bot: from === ABA_BOT, first_name: 'x' },
    ...(text === null ? {} : { text }),
    ...(fwd ? { forward_origin: { type: 'user', date: 1, sender_user: { id: 5 } } } : {}),
    ...(joined ? { new_chat_members: joined.map((uid) => ({ id: uid, is_bot: true, first_name: 'b' })) } : {}),
  },
});

/** Fake Bot API with real queue semantics: updates stay until confirmed by offset > update_id. */
function fakeTelegram({ updates = [], webhookUrl = '', memberStatus = 'administrator', unknownChats = [], events = [] } = {}) {
  let pending = [...updates];
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = url.slice(url.lastIndexOf('/') + 1);
    const params = JSON.parse(init.body);
    calls.push({ method, params });
    const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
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

/** Stand-in for MerchantService: which group belongs to which ABA account. */
function fakeMerchants(links = { [String(CHAT)]: { accountId: 7, merchantId: 3, khqrName: 'BOU BIBI', status: 'active' } }) {
  const calls = [];
  return {
    calls,
    links,
    async resolveChat(chatId) {
      return links[String(chatId)] ?? null;
    },
    async pairChat(code, { chatId, title }) {
      calls.push(['pair', code, chatId, title]);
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

const makeCollector = ({ tg, pipeline, logger = captureLogger(), senderIds = [String(ABA_BOT)], merchants = fakeMerchants() }) =>
  new TelegramBotCollector({ config: { tg: { botToken: TOKEN, senderIds } }, pipeline, merchants, logger, api: tg.api });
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
    merchantId: 3, accountId: 7, expectedName: 'BOU BIBI',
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

test('a bot with a webhook cannot long-poll: fatal at start', async () => {
  const hooked = fakeTelegram({ webhookUrl: 'https://example.com/hook' });
  await assert.rejects(makeCollector({ tg: hooked, pipeline: fakePipeline([]) }).start(), (err) => err.fatal === true);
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
