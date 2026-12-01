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
const upd = ({ id, chat = CHAT, from = ABA_BOT, text = abaText(id), fwd = false }) => ({
  update_id: nextUpdateId++,
  message: {
    message_id: id,
    date: 1796000000 + id,
    chat: { id: chat, type: 'supergroup', title: 'BOU BIBI' },
    from: { id: from, is_bot: from === ABA_BOT, first_name: 'x' },
    ...(text === null ? {} : { text }),
    ...(fwd ? { forward_origin: { type: 'user', date: 1, sender_user: { id: 5 } } } : {}),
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

const makeCollector = ({ tg, pipeline, logger = captureLogger(), senderIds = [String(ABA_BOT)], chatIds = [String(CHAT)] }) =>
  new TelegramBotCollector({ config: { tg: { botToken: TOKEN, chatIds, senderIds } }, pipeline, logger, api: tg.api });

test('stores only the ABA bot messages from the configured chat, confirms only after storing', async () => {
  const events = [];
  const updates = [
    upd({ id: 1 }),                      // genuine
    upd({ id: 2, from: STAFF }),         // staff typing a fake
    upd({ id: 3, fwd: true }),           // forwarded copy
    upd({ id: 4, chat: -100555 }),       // ABA bot in another chat
    upd({ id: 5, text: null }),          // sticker / photo without caption
    upd({ id: 6 }),                      // genuine
  ];
  const tg = fakeTelegram({ updates, events });
  const pipeline = fakePipeline(events);
  const collector = makeCollector({ tg, pipeline });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();

  assert.deepEqual(pipeline.submitted.map((m) => m.tgMessageId), [1, 6]);
  assert.deepEqual(pipeline.submitted[0], {
    text: abaText(1), receivedAt: new Date((1796000000 + 1) * 1000), source: 'telegram_bot', tgChatId: String(CHAT), tgMessageId: 1,
  });
  const confirm = events.findIndex((e) => /^getUpdates:\d+$/.test(e));
  assert.equal(events[confirm], `getUpdates:${updates.at(-1).update_id + 1}`);
  assert.ok(events.indexOf('stored:1') < confirm && events.indexOf('stored:6') < confirm, events.join(' '));
  assert.deepEqual(collector.status().ignoredUntrusted, 2);
  assert.deepEqual(tg.calls.find((c) => c.method === 'setMySettings').params, { can_communicate_with_bots: true });
  assert.deepEqual(tg.calls.find((c) => c.method === 'getUpdates').params.allowed_updates, ['message', 'channel_post']);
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

test('channel posts are accepted when the channel itself is the trusted sender', async () => {
  const events = [];
  const post = {
    update_id: nextUpdateId++,
    channel_post: { message_id: 3, date: 1796000003, chat: { id: CHANNEL, type: 'channel' }, sender_chat: { id: CHANNEL }, text: abaText(3) },
  };
  const tg = fakeTelegram({ updates: [post], events });
  const pipeline = fakePipeline(events);
  const collector = makeCollector({ tg, pipeline, chatIds: [String(CHANNEL)], senderIds: [String(CHANNEL)] });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.deepEqual(pipeline.submitted.map((m) => m.tgChatId), [String(CHANNEL)]);
});

test('diagnostics: webhook set -> fatal; bot not admin -> clear error', async () => {
  const hooked = fakeTelegram({ webhookUrl: 'https://example.com/hook' });
  await assert.rejects(makeCollector({ tg: hooked, pipeline: fakePipeline([]) }).start(), (err) => err.fatal === true);

  const logger = captureLogger();
  const member = fakeTelegram({ memberStatus: 'member' });
  const collector = makeCollector({ tg: member, pipeline: fakePipeline([]), logger });
  await collector.start();
  await collector.stop();
  assert.ok(logger.lines.some(([lvl, , msg]) => lvl === 'error' && /not an admin/.test(msg)));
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
});

test('wrong TG_CHAT_IDS (missing minus): refuses to poll, so queued messages are not consumed', async () => {
  const tg = fakeTelegram({ updates: [upd({ id: 1 })], unknownChats: ['1005555555555'] });
  const logger = captureLogger();
  const collector = makeCollector({ tg, pipeline: fakePipeline([]), logger, chatIds: ['1005555555555'] });
  await assert.rejects(collector.start(), /not polling/);
  assert.equal(tg.calls.filter((c) => c.method === 'getUpdates').length, 0);
  assert.equal(tg.pending().length, 1, 'the ABA message must still be waiting at Telegram');
  assert.ok(logger.lines.some(([, obj]) => obj?.hint === 'group ids are negative: did you mean -1005555555555?'));
  assert.equal(chatIdHint('-1005555555555'), undefined);
});

test('ABA bot posting in a chat outside TG_CHAT_IDS is skipped with a warning', async () => {
  const tg = fakeTelegram({ updates: [upd({ id: 1, chat: -100555 }), upd({ id: 2, chat: -100555, from: STAFF })] });
  const logger = captureLogger();
  const pipeline = fakePipeline([]);
  const collector = makeCollector({ tg, pipeline, logger });
  await collector.start();
  await until(() => tg.pending().length === 0);
  await collector.stop();
  assert.equal(pipeline.submitted.length, 0);
  const warns = logger.lines.filter(([lvl, , msg]) => lvl === 'warn' && /not in TG_CHAT_IDS/.test(msg));
  assert.equal(warns.length, 1);
  assert.equal(warns[0][1].chatId, '-100555');
});
