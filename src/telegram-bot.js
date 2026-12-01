import { setTimeout as delay } from 'node:timers/promises';
import { looksLikeAba } from './parser.js';

const API_BASE = 'https://api.telegram.org';
const LONG_POLL_SEC = 50;
const ALLOWED_UPDATES = ['message', 'channel_post'];

/** Minimal Bot API client on top of the built-in fetch. Error messages never contain the token. */
export class TelegramBotApi {
  constructor(token, { fetchImpl = globalThis.fetch } = {}) {
    this.token = token;
    this.fetch = fetchImpl;
  }

  async call(method, params = {}, { timeoutMs = 15_000, signal } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await this.fetch(`${API_BASE}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      const why = err.name === 'TimeoutError' ? 'timed out' : err.name === 'AbortError' ? 'aborted' : err.message;
      throw new Error(`${method}: ${why}${err.cause?.code ? ` (${err.cause.code})` : ''}`);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw Object.assign(new Error(`${method}: HTTP ${res.status} without JSON body`), { code: res.status });
    }
    if (!body.ok) {
      throw Object.assign(new Error(`${method}: ${body.description ?? `HTTP ${res.status}`}`), {
        code: body.error_code ?? res.status,
        retryAfter: body.parameters?.retry_after,
      });
    }
    return body.result;
  }
}

/** Explains the most common TG_CHAT_IDS mistake: group and supergroup ids are negative. */
export function chatIdHint(chatId) {
  if (/^100\d{9,}$/.test(chatId)) return `group ids are negative: did you mean -${chatId}?`;
  if (/^\d+$/.test(chatId)) return 'positive ids are private chats; group/supergroup ids are negative (-100...)';
  return undefined;
}

/** Returns why bot mode cannot run, or null when it can. */
export function telegramBotConfigProblem(tg) {
  if (!tg.botToken) return 'TG_BOT_TOKEN not set';
  if (!tg.senderIds.length) return 'TG_SENDER_IDS is empty (run: npm run tg:discover)';
  return null;
}

/**
 * Bot mode (Bot API 10.0+): a normal bot that is an admin of the group where the ABA bot posts.
 * With Bot-to-Bot Communication Mode on, Telegram delivers the ABA bot's messages to it.
 *
 * Fast    : getUpdates long polling -> Telegram answers the moment a message arrives.
 * No loss : an update is confirmed only by asking for offset > update_id, and we do that only after
 *           the batch is stored in MariaDB. A crash before that = Telegram re-delivers (kept 24h),
 *           and the duplicate is absorbed by the pipeline.
 */
export class TelegramBotCollector {
  name = 'bot';
  #stop = new AbortController();
  #loop = null;
  #offset;

  constructor({ config, pipeline, logger, api }) {
    this.api = api ?? new TelegramBotApi(config.tg.botToken);
    this.pipeline = pipeline;
    this.log = logger.child({ mod: 'telegram-bot' });
    this.chats = new Set(config.tg.chatIds);
    this.senders = new Set(config.tg.senderIds);
    this.state = { bot: null, polling: false, received: 0, ignoredUntrusted: 0, lastUpdateAt: null, lastError: null };
  }

  status() {
    return { ...this.state };
  }

  async start() {
    const me = await this.api.call('getMe');
    this.state.bot = me.username;
    const hook = await this.api.call('getWebhookInfo');
    if (hook.url) {
      throw Object.assign(new Error(`bot has a webhook (${hook.url}), so long polling cannot run; use a dedicated bot`),
        { fatal: true });
    }
    // Needed to receive other bots' messages (Bot API 10.0+). Idempotent; same switch as in @BotFather.
    await this.api.call('setMySettings', { can_communicate_with_bots: true }).catch((err) =>
      this.log.warn({ err: err.message }, 'could not enable Bot-to-Bot Communication Mode; enable it in @BotFather'));
    this.log.info({ bot: me.username, id: me.id, privacyDisabled: me.can_read_all_group_messages }, 'Telegram bot connected');

    const reachable = [];
    for (const chatId of this.chats) {
      try {
        const member = await this.api.call('getChatMember', { chat_id: chatId, user_id: me.id });
        if (member.status === 'left' || member.status === 'kicked') throw new Error(`bot status is "${member.status}"`);
        reachable.push(chatId);
        const admin = member.status === 'administrator' || member.status === 'creator';
        if (!admin && !me.can_read_all_group_messages) {
          this.log.error({ chatId, status: member.status }, 'bot is not an admin here, so it will NOT receive the ABA bot messages');
        }
      } catch (err) {
        this.log.error({ chatId, err: err.message, hint: chatIdHint(chatId) }, 'bot cannot access this chat: add it to the group as admin');
      }
    }
    if (this.chats.size && !reachable.length) {
      // Polling now would confirm (= make Telegram drop) ABA messages that the chat filter rejects.
      // Leave them queued at Telegram (kept 24h) until TG_CHAT_IDS / group membership is fixed.
      throw new Error('bot cannot reach any chat in TG_CHAT_IDS; not polling, so no message is consumed');
    }
    this.#loop = this.#run();
  }

  async stop() {
    this.#stop.abort();
    await Promise.race([this.#loop, delay(2000)]).catch(() => {});
  }

  async #run() {
    const signal = this.#stop.signal;
    this.state.polling = true;
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.api.call(
          'getUpdates',
          { offset: this.#offset, timeout: LONG_POLL_SEC, allowed_updates: ALLOWED_UPDATES },
          { timeoutMs: (LONG_POLL_SEC + 15) * 1000, signal },
        );
        backoff = 1000;
        if (!updates.length) continue;
        await Promise.all(updates.map((u) => this.#handle(u))); // stored in MariaDB...
        this.#offset = updates[updates.length - 1].update_id + 1; // ...then confirmed by the next call
        this.state.lastUpdateAt = new Date().toISOString();
      } catch (err) {
        if (signal.aborted) break;
        this.state.lastError = `${new Date().toISOString()} ${err.message}`;
        this.log.error({ err: err.message, code: err.code }, err.code === 409
          ? 'another process is polling this bot token (run a single instance)'
          : 'getUpdates failed, retrying');
        await delay(err.retryAfter ? err.retryAfter * 1000 : backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
    this.state.polling = false;
  }

  #handle(update) {
    const msg = update.message ?? update.channel_post;
    if (!msg?.chat) return undefined;
    const chatId = String(msg.chat.id);
    if (msg.migrate_to_chat_id && this.chats.has(chatId)) {
      this.log.warn({ chatId, newChatId: String(msg.migrate_to_chat_id) },
        'group was upgraded to a supergroup: put the new id in TG_CHAT_IDS');
    }
    const text = msg.text ?? msg.caption;
    if (!text) return undefined;
    const senderId = String(msg.from?.id ?? msg.sender_chat?.id ?? '');
    if (this.chats.size && !this.chats.has(chatId)) {
      if (this.senders.has(senderId)) {
        this.log.warn({ chatId, senderId }, 'ABA bot message in a chat that is not in TG_CHAT_IDS was skipped (add the id if it is this shop)');
      }
      return undefined;
    }

    // Only the ABA bot itself is trusted; people can type or forward look-alike texts into the group.
    const forwarded = Boolean(msg.forward_origin || msg.forward_date);
    if (!this.senders.has(senderId) || forwarded) {
      if (looksLikeAba(text)) {
        this.state.ignoredUntrusted++;
        this.log.warn({ chatId, senderId, forwarded }, 'ABA-looking message from a sender not in TG_SENDER_IDS was ignored');
      }
      return undefined;
    }

    this.state.received++;
    return this.pipeline.submit({
      text,
      receivedAt: new Date(msg.date * 1000),
      source: 'telegram_bot',
      tgChatId: chatId,
      tgMessageId: msg.message_id,
    });
  }
}
