import fs from 'node:fs';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage } from 'telegram/events/index.js';
import { Logger } from 'telegram/extensions/index.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { looksLikeAba } from './parser.js';

const OVERLAP = 20; // re-read this many message ids below the newest seen -> catches dropped live updates
const STARTUP_MAX = 5000; // max messages per chat when catching up after downtime

export function createTelegramClient(tg, session = '') {
  return new TelegramClient(new StringSession(session), tg.apiId, tg.apiHash, {
    connectionRetries: 10,
    retryDelay: 3000,
    autoReconnect: true,
    floodSleepThreshold: 120,
    baseLogger: new Logger(LogLevel.ERROR),
  });
}

/** Returns why the collector cannot run, or null when it can. */
export function telegramConfigProblem(tg) {
  if (!tg.apiId || !tg.apiHash) return 'TG_API_ID / TG_API_HASH not set';
  if (!fs.existsSync(tg.sessionFile)) return `no session file at ${tg.sessionFile} (run: npm run tg:login)`;
  if (!tg.senderIds.length) return 'TG_SENDER_IDS is empty (run: npm run tg:discover)';
  return null;
}

/**
 * Reads ABA bot notifications with a Telegram *user* session (MTProto): works in groups and in a private
 * chat with the ABA bot, and can backfill history. (Since Bot API 10.0 a regular bot can also see other
 * bots' group messages when Bot-to-Bot Communication Mode is on and it is a group admin.)
 *
 * Fast path : live NewMessage updates (pushed by Telegram, typically < 1s).
 * Safety net: on start, fetch everything after the last stored message id (downtime catch-up);
 *             then every TG_POLL_INTERVAL_SEC re-read the newest messages (live updates can be dropped
 *             after reconnects). Duplicates from these overlaps are absorbed by the pipeline.
 */
export class TelegramCollector {
  name = 'user';
  #client = null;
  #timer = null;
  #polling = false;
  #stopped = false;
  #lastSeen = new Map(); // chatId -> newest message id seen
  #pollChats = new Set();
  #warned = new Set();

  constructor({ config, pipeline, repo, logger, clientFactory = createTelegramClient }) {
    this.clientFactory = clientFactory;
    this.tg = config.tg;
    this.pipeline = pipeline;
    this.repo = repo;
    this.log = logger.child({ mod: 'telegram' });
    this.chats = new Set(this.tg.chatIds);
    this.senders = new Set(this.tg.senderIds);
    this.state = { enabled: true, liveMessages: 0, recovered: 0, ignoredUntrusted: 0, lastPollAt: null, lastError: null };
  }

  status() {
    return { ...this.state, connected: Boolean(this.#client?.connected) };
  }

  async start() {
    if (this.#client) await this.#client.destroy().catch(() => {});
    const client = this.clientFactory(this.tg, fs.readFileSync(this.tg.sessionFile, 'utf8').trim());
    this.#client = client;
    await client.connect();
    if (!(await client.checkAuthorization())) throw new Error('Telegram session is not logged in (run: npm run tg:login)');
    const me = await client.getMe();
    this.log.info({ account: me.username ?? me.firstName, id: me.id?.toString() }, 'Telegram connected');

    // Populate the entity cache so numeric chat ids can be resolved by getMessages().
    await client.getDialogs({ limit: 500 });
    client.addEventHandler((event) => this.#handle(event.message, 'live'), new NewMessage({}));

    if (!this.chats.size) {
      this.log.warn('TG_CHAT_IDS is empty: only live messages are read (no catch-up / safety polling)');
      return;
    }
    for (const chatId of this.chats) {
      try {
        await client.getInputEntity(chatId);
      } catch {
        this.log.error({ chatId }, 'chat not found in this account\'s dialogs; check TG_CHAT_IDS');
        continue;
      }
      this.#pollChats.add(chatId);
      const last = await this.repo.maxTelegramMessageId(chatId);
      if (last) this.#lastSeen.set(chatId, last);
      await this.#sync(chatId, 'backfill').catch((err) => this.#fetchError(err, chatId));
    }
    clearInterval(this.#timer);
    this.#timer = setInterval(() => this.#pollAll(), this.tg.pollIntervalSec * 1000);
  }

  async stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    await this.#client?.destroy().catch(() => {});
  }

  async #sync(chatId, via) {
    const last = this.#lastSeen.get(chatId);
    const opts = last
      ? { minId: Math.max(0, last - OVERLAP), limit: via === 'backfill' ? STARTUP_MAX : 500 }
      : { limit: via === 'backfill' ? this.tg.backfillLimit : OVERLAP };
    const messages = await this.#client.getMessages(chatId, opts);
    for (const msg of [...messages].reverse()) this.#handle(msg, via); // oldest first -> ids follow time
    if (via === 'backfill') this.log.info({ chatId, fromMessageId: last ?? null, fetched: messages.length }, 'catch-up done');
  }

  async #pollAll() {
    if (this.#polling || this.#stopped) return;
    this.#polling = true;
    try {
      for (const chatId of this.#pollChats) await this.#sync(chatId, 'poll').catch((err) => this.#fetchError(err, chatId));
      this.state.lastPollAt = new Date().toISOString();
    } finally {
      this.#polling = false;
    }
  }

  #fetchError(err, chatId) {
    this.state.lastError = `${new Date().toISOString()} ${err.message}`;
    this.log.error({ err, chatId }, 'Telegram fetch failed');
  }

  #handle(msg, via) {
    if (!msg || typeof msg.message !== 'string' || !msg.message) return;
    const chatId = msg.chatId?.toString();
    const senderId = msg.senderId?.toString();

    if (this.chats.size) {
      if (!this.chats.has(chatId)) {
        if (via === 'live' && this.senders.has(senderId)) {
          this.log.warn({ chatId, senderId }, 'ABA bot message in a chat that is not in TG_CHAT_IDS was skipped (add the id if it is this shop)');
        }
        return;
      }
      if (msg.id > (this.#lastSeen.get(chatId) ?? 0)) this.#lastSeen.set(chatId, msg.id);
    }

    // Only the ABA bot itself is trusted. Anyone can type or forward a look-alike text into a group.
    if (!this.senders.has(senderId) || msg.fwdFrom) {
      const key = `${chatId}:${msg.id}`;
      if (this.chats.size && looksLikeAba(msg.message) && !this.#warned.has(key)) {
        if (this.#warned.size > 1000) this.#warned.clear();
        this.#warned.add(key);
        this.state.ignoredUntrusted++;
        this.log.warn({ chatId, senderId, messageId: msg.id, forwarded: Boolean(msg.fwdFrom) },
          'ABA-looking message from a sender not in TG_SENDER_IDS was ignored');
      }
      return;
    }

    if (via === 'live') this.state.liveMessages++;
    this.pipeline
      .submit({
        text: msg.message,
        receivedAt: new Date(msg.date * 1000),
        source: 'telegram',
        tgChatId: chatId,
        tgMessageId: msg.id,
      })
      .then((r) => {
        if (via !== 'live' && r.status === 'inserted') {
          this.state.recovered++;
          this.log.info({ trxId: r.trxId, via }, 'stored a message that was not received live');
        }
      })
      .catch((err) => this.log.error({ err, chatId, messageId: msg.id }, 'could not store Telegram message'));
  }
}
