import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { TelegramCollector } from '../src/telegram.js';

const CHAT = '-1001234567890';
const ABA_BOT = '777000';
const STAFF = '888000';
const big = (v) => ({ toString: () => String(v) });
const abaText = (trx) => `$1.00 paid by A B (*001) on Nov 30, 05:02 PM via ABA PAY at SHOP. Trx. ID: ${trx}, APV: 1.`;
const tgMsg = ({ id, chat = CHAT, sender = ABA_BOT, text = abaText(id), fwd = false }) =>
  ({ id, chatId: big(chat), senderId: big(sender), message: text, date: 1796000000 + id, fwdFrom: fwd ? {} : undefined });

/** Minimal stand-in for the GramJS TelegramClient surface the collector uses. */
function fakeClient(history) {
  const handlers = [];
  const calls = [];
  return {
    calls,
    connected: true,
    async connect() {},
    async checkAuthorization() { return true; },
    async getMe() { return { username: 'me', id: big(1) }; },
    async getDialogs() { return []; },
    async getInputEntity(id) {
      if (!history[id]) throw new Error('Could not find the input entity');
      return {};
    },
    addEventHandler(fn) { handlers.push(fn); },
    async getMessages(chatId, opts) {
      calls.push({ chatId, ...opts });
      const rows = (history[chatId] ?? []).filter((m) => !opts.minId || m.id > opts.minId);
      return rows.slice(-opts.limit).reverse(); // GramJS returns newest first
    },
    async destroy() {},
    emit(message) { for (const h of handlers) h({ message }); },
  };
}

function setup({ lastStored = null, history }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgtest-'));
  const sessionFile = path.join(dir, 'telegram.session');
  fs.writeFileSync(sessionFile, 'fake');
  const submitted = [];
  const pipeline = { submit: async (m) => { submitted.push(m); return { status: 'inserted', trxId: String(m.tgMessageId) }; } };
  const repo = { maxTelegramMessageId: async () => lastStored };
  const client = fakeClient(history);
  const collector = new TelegramCollector({
    config: { tg: { sessionFile, chatIds: [CHAT], senderIds: [ABA_BOT], pollIntervalSec: 0.05, backfillLimit: 200 } },
    pipeline,
    repo,
    logger: pino({ level: 'silent' }),
    clientFactory: () => client,
  });
  return { collector, client, submitted, history };
}

test('catch-up after downtime starts just below the last stored message, oldest first, ABA bot only', async () => {
  const history = {
    [CHAT]: Array.from({ length: 30 }, (_, i) => tgMsg({ id: i + 1, sender: i % 3 === 0 ? STAFF : ABA_BOT })),
  };
  const { collector, client, submitted } = setup({ lastStored: 25, history });
  await collector.start();
  await collector.stop();

  assert.deepEqual(client.calls[0], { chatId: CHAT, minId: 5, limit: 5000 });
  const ids = submitted.map((m) => m.tgMessageId);
  assert.deepEqual(ids, ids.toSorted((a, b) => a - b));
  assert.ok(ids.every((id) => (id - 1) % 3 !== 0), 'staff messages must not be submitted');
  assert.equal(ids[0], 6);
  assert.equal(submitted[0].tgChatId, CHAT);
  assert.equal(submitted[0].source, 'telegram');
  assert.equal(submitted[0].receivedAt.getTime(), (1796000000 + 6) * 1000);
});

test('first run fetches TG_BACKFILL_LIMIT recent messages', async () => {
  const { collector, client } = setup({ history: { [CHAT]: [tgMsg({ id: 1 })] } });
  await collector.start();
  await collector.stop();
  assert.deepEqual(client.calls[0], { chatId: CHAT, limit: 200 });
});

test('live: only non-forwarded messages from the ABA bot in the configured chat are accepted', async () => {
  const { collector, client, submitted } = setup({ history: { [CHAT]: [] } });
  await collector.start();
  submitted.length = 0;

  client.emit(tgMsg({ id: 100 }));                          // genuine
  client.emit(tgMsg({ id: 101, sender: STAFF }));           // staff typing a fake
  client.emit(tgMsg({ id: 102, fwd: true }));               // forwarded copy of a real one
  client.emit(tgMsg({ id: 103, chat: '-100999' }));         // ABA bot in another chat
  client.emit({ id: 104, chatId: big(CHAT), senderId: big(ABA_BOT), message: '' }); // media/service

  await collector.stop();
  assert.deepEqual(submitted.map((m) => m.tgMessageId), [100]);
  const st = collector.status();
  assert.equal(st.liveMessages, 1);
  assert.equal(st.ignoredUntrusted, 2);
});

test('safety polling picks up messages the live stream never delivered', async () => {
  const history = { [CHAT]: [tgMsg({ id: 1 })] };
  const { collector, client, submitted } = setup({ lastStored: 1, history });
  await collector.start();
  history[CHAT].push(tgMsg({ id: 2 }), tgMsg({ id: 3 })); // arrive without a live event
  await new Promise((r) => setTimeout(r, 200));
  await collector.stop();

  assert.ok(submitted.some((m) => m.tgMessageId === 3));
  const poll = client.calls.at(-1);
  assert.equal(poll.limit, 500);
  assert.ok(poll.minId <= 1, 'poll window overlaps the newest seen id');
  assert.ok(collector.status().recovered >= 2);
});
