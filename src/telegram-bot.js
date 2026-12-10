import { setTimeout as delay } from 'node:timers/promises';
import { looksLikeAba } from './parser.js';
import { looksLikeWoori } from './parser-woori.js';
import { WOORI_BOT_USERNAME, bankName } from './banks.js';

const API_BASE = 'https://api.telegram.org';
const LONG_POLL_SEC = 50;
const ALLOWED_UPDATES = ['message', 'channel_post', 'my_chat_member'];
// waits after a failed getUpdates (doubling up to the max; Telegram's retry_after wins) and between getMe tries
const DEFAULT_TIMING = { firstBackoffMs: 1000, maxBackoffMs: 10_000, identifyRetryMs: [3000, 5000, 10_000] };
const KEEP_ERRORS = 20;
const WHERE = { poll: 'getUpdates', handle: 'handle', store: 'store' };
const looksLikeBank = (text) => looksLikeAba(text) || looksLikeWoori(text);
// what the group still has to do after "/pair", by the bank of the account
const NEXT_STEP = {
  ABA: 'ขั้นต่อไป: เปิดแอป ABA แล้วตั้งให้ส่งแจ้งเตือนรายการเข้าที่กลุ่มนี้',
  WOORI: `ขั้นต่อไป: เพิ่ม @${WOORI_BOT_USERNAME} เข้ากลุ่มนี้ พิมพ์ /start แล้วนำ Group ID ที่ได้ไปตั้ง Woori WON Alert ในแอป Woori (เลือกเฉพาะรายการเงินเข้า)`,
};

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
  if (!tg.senderIds.length) return 'TG_SENDER_IDS is empty';
  return null;
}

/**
 * Platform bot (Bot API 10.0+). One bot sits in every merchant's bank notification group. Each message is
 * routed by its chat id to the account linked to that group (MerchantService.resolveChat):
 *   - "/pair CODE" in a group links the group to the account that generated the code in the console,
 *   - the bot of the account's bank joining / posting marks the account as connected,
 *   - notifications from a trusted bank bot (ABA: TG_SENDER_IDS; Woori: TG_WOORI_SENDER_IDS, or its username until
 *     that is set) are stored with that bank for the account (or as "unrouted" if the group is not linked yet; they
 *     are attached automatically once it is). Another bank's bot in an account's group is stored but flagged.
 *
 * Fast    : getUpdates long polling -> Telegram answers the moment a message arrives.
 * No loss : an update is confirmed only by asking for offset > update_id, and we do that only after
 *           the batch is stored in MariaDB. A crash before that = Telegram re-delivers (kept 24h),
 *           and the duplicate is absorbed by the pipeline.
 * No stall: reading starts at once (getMe / getWebhookInfo run alongside, retried), a failed poll waits at most
 *           maxBackoffMs (or Telegram's retry_after), every wait can be cut short by reconnect(), and status() says
 *           which step the loop is in and since when; a webhook or a refused token stops it with `fatal` set.
 */
export class TelegramBotCollector {
  name = 'bot';
  #stop = new AbortController();
  #loop = null;
  #cycle = null; // the current poll or error wait: reconnect() aborts it
  #identifying = false;
  #selfId; // the bot's own id, from its token, until getMe answers
  #errors = [];
  #offset;
  #connected = new Set();
  #touched = new Map();
  #pairAttempts = new Map();
  #linkAttempts = new Map();
  #namedWoori = new Set();

  /** privateLinks: links a private chat from "/start CODE" (the superadmin's fee report, FeeTelegram). */
  constructor({ config, pipeline, merchants, logger, api, audit = null, privateLinks = null, timing = {} }) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.#selfId = /^(\d+):/.exec(String(config.tg.botToken ?? ''))?.[1] ?? null;
    this.audit = audit;
    this.privateLinks = privateLinks;
    this.api = api ?? new TelegramBotApi(config.tg.botToken);
    this.pipeline = pipeline;
    this.merchants = merchants;
    this.log = logger.child({ mod: 'telegram-bot' });
    // trusted bank bots (or channels) by id -> bank; the Woori bot is known by its username until its id is pinned
    const woori = config.tg.wooriSenderIds ?? [];
    this.senderBanks = new Map([...config.tg.senderIds.map((id) => [String(id), 'ABA']), ...woori.map((id) => [String(id), 'WOORI'])]);
    this.wooriByName = woori.length === 0;
    this.me = null;
    this.state = {
      bot: null, polling: false, phase: 'idle', phaseSince: null, startedAt: null, reconnectedAt: null, lastPollOkAt: null,
      received: 0, unrouted: 0, ignoredUntrusted: 0, lastUpdateAt: null,
      consecutiveErrors: 0, lastError: null, lastErrorAt: null, fatal: null,
    };
  }

  /**
   * phase: 'poll' (waiting for Telegram), 'handle' (routing a batch), 'store' (waiting for MariaDB), 'wait' (after an
   * error), 'stopped'; phaseSince says since when. fatal: null | 'webhook' | 'unauthorized' (polling stopped).
   */
  status() {
    return { ...this.state };
  }

  /** The last failures of getMe / getUpdates / storing, newest first: { at, where, error, code }. */
  recentErrors() {
    return this.#errors.map((e) => ({ ...e }));
  }

  /** Starts reading at once; getMe and the webhook check run alongside and are retried. Never throws. */
  async start() {
    this.state.startedAt = new Date().toISOString();
    this.#identify();
    this.#loop = this.#run();
  }

  async stop() {
    this.#stop.abort();
    await Promise.race([this.#loop, delay(2000)]).catch(() => {});
  }

  /**
   * The superadmin's "reconnect": a hanging poll or an error wait ends and the bot polls again right away (updates
   * not stored yet are delivered again, nothing is confirmed twice); a stopped loop starts again; getMe is asked again.
   */
  reconnect() {
    if (this.#stop.signal.aborted) return this.status();
    this.state.fatal = null;
    this.state.reconnectedAt = new Date().toISOString();
    this.#cycle?.abort();
    if (!this.state.polling) this.#loop = this.#run();
    this.#identify();
    return this.status();
  }

  /** The bot's own Telegram id: from getMe, or from its token until getMe has answered. */
  get botId() {
    return this.me?.id ?? this.#selfId;
  }

  #isMe(id) {
    const me = this.me?.id ?? this.#selfId;
    return me != null && String(id) === String(me);
  }

  #phase(phase) {
    this.state.phase = phase;
    this.state.phaseSince = new Date().toISOString();
  }

  #error(where, err) {
    const at = new Date().toISOString();
    this.#errors.unshift({ at, where, error: String(err.message), code: err.code ?? null });
    this.#errors.length = Math.min(this.#errors.length, KEEP_ERRORS);
    this.state.lastError = `${at} ${err.message}`;
    this.state.lastErrorAt = at;
  }

  #fatal(kind, message) {
    this.state.fatal = kind;
    this.log.error({ kind }, message);
    this.#cycle?.abort();
  }

  /** A wait that stop() — and, given the cycle's signal, reconnect() — cuts short. */
  #sleep(ms, signal = null) {
    return delay(ms, undefined, { signal: signal ? AbortSignal.any([this.#stop.signal, signal]) : this.#stop.signal }).catch(() => {});
  }

  /** getMe (the bot's name and id), the webhook check and bot-to-bot mode; retried until done or fatal. */
  async #identify() {
    if (this.#identifying) return;
    this.#identifying = true;
    try {
      for (let attempt = 0; !this.#stop.signal.aborted; attempt++) {
        try {
          const me = await this.api.call('getMe');
          this.me = me;
          this.state.bot = me.username;
          const hook = await this.api.call('getWebhookInfo');
          if (hook.url) {
            this.#fatal('webhook', `bot has a webhook (${hook.url}), so long polling cannot run; use a dedicated bot`);
            return;
          }
          // Needed to receive other bots' messages (Bot API 10.0+). Idempotent; same switch as in @BotFather.
          await this.api.call('setMySettings', { can_communicate_with_bots: true }).catch((err) =>
            this.log.warn({ err: err.message }, 'could not enable Bot-to-Bot Communication Mode; enable it in @BotFather'));
          this.log.info({ bot: me.username, id: me.id, privacyDisabled: me.can_read_all_group_messages }, 'Telegram bot connected');
          return;
        } catch (err) {
          this.#error('getMe', err);
          if (err.code === 401 || err.code === 404) {
            this.#fatal('unauthorized', 'Telegram refused the bot token (TG_BOT_TOKEN)');
            return;
          }
          this.log.warn({ err: err.message, attempt: attempt + 1 }, 'could not reach Telegram (getMe), retrying');
          const waits = this.timing.identifyRetryMs;
          await this.#sleep(err.retryAfter != null ? err.retryAfter * 1000 : waits[Math.min(attempt, waits.length - 1)]);
        }
      }
    } finally {
      this.#identifying = false;
    }
  }

  async #run() {
    const stop = this.#stop.signal;
    this.state.polling = true;
    let backoff = this.timing.firstBackoffMs;
    try {
      while (!stop.aborted && !this.state.fatal) {
        const cycle = new AbortController();
        this.#cycle = cycle;
        try {
          this.#phase('poll');
          const updates = await this.api.call(
            'getUpdates',
            { offset: this.#offset, timeout: LONG_POLL_SEC, allowed_updates: ALLOWED_UPDATES },
            { timeoutMs: (LONG_POLL_SEC + 15) * 1000, signal: AbortSignal.any([stop, cycle.signal]) },
          );
          this.state.lastPollOkAt = new Date().toISOString();
          this.state.consecutiveErrors = 0;
          backoff = this.timing.firstBackoffMs;
          if (!updates.length) continue;
          // Route each message in arrival order (so the earlier of two equal payments gets the lower id),
          // but let the pipeline write the whole batch together.
          this.#phase('handle');
          const stored = [];
          for (const u of updates) {
            const r = await this.#handle(u);
            if (r) stored.push(r.stored);
          }
          this.#phase('store');
          await Promise.all(stored); // stored in MariaDB...
          this.#offset = updates[updates.length - 1].update_id + 1; // ...then confirmed by the next call
          this.state.lastUpdateAt = new Date().toISOString();
        } catch (err) {
          if (stop.aborted) break;
          const where = WHERE[this.state.phase] ?? this.state.phase;
          if (cycle.signal.aborted) {
            // reconnect (or fatal) ended this round: poll again at once. Only the aborted poll itself is no error;
            // a batch that failed to route or store meanwhile is one (Telegram delivers it again).
            if (where !== 'getUpdates') {
              this.state.consecutiveErrors++;
              this.#error(where, err);
            }
            continue;
          }
          this.state.consecutiveErrors++;
          this.#error(where, err);
          if (err.code === 401 || err.code === 404) {
            this.#fatal('unauthorized', 'Telegram refused the bot token (TG_BOT_TOKEN): polling stopped');
            break;
          }
          if (err.code === 409 && /webhook/i.test(String(err.message))) {
            this.#fatal('webhook', 'bot has a webhook, so long polling cannot run; use a dedicated bot');
            break;
          }
          this.log.error({ err: err.message, code: err.code, where }, where !== 'getUpdates'
            ? 'batch not stored, Telegram will deliver it again'
            : err.code === 409 ? 'another process is polling this bot token (run a single instance)' : 'getUpdates failed, retrying');
          this.#phase('wait');
          await this.#sleep(err.retryAfter != null ? err.retryAfter * 1000 : backoff, cycle.signal);
          backoff = Math.min(backoff * 2, this.timing.maxBackoffMs);
        }
      }
    } finally {
      this.state.polling = false;
      this.#phase('stopped');
    }
  }

  /** 'ABA' | 'WOORI' when a Telegram user / bot / channel is a trusted bank bot, else null. */
  #bankOf(sender) {
    if (!sender) return null;
    const id = String(sender.id ?? '');
    const known = this.senderBanks.get(id);
    if (known) return known;
    if (this.wooriByName && sender.is_bot && String(sender.username ?? '').toLowerCase() === WOORI_BOT_USERNAME.toLowerCase()) {
      if (!this.#namedWoori.has(id)) {
        this.#namedWoori.add(id);
        this.log.warn({ botId: id }, `Woori bot accepted by its username; pin it: TG_WOORI_SENDER_IDS=${id}`);
      }
      return 'WOORI';
    }
    return null;
  }

  async #reply(chatId, text) {
    await this.api.call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } })
      .catch((err) => this.log.warn({ err: err.message, chatId }, 'could not reply in group'));
  }

  async #pair(chatId, title, code) {
    const now = Date.now();
    const recent = (this.#pairAttempts.get(chatId) ?? []).filter((t) => now - t < 3_600_000);
    recent.push(now);
    this.#pairAttempts.set(chatId, recent);
    if (recent.length > 10) return this.#reply(chatId, '❌ ลองผูกกลุ่มบ่อยเกินไป รอ 1 ชั่วโมงแล้วลองใหม่');
    try {
      const account = await this.merchants.pairChat(code, { chatId, title });
      this.log.info({ chatId, account: account.id, merchantId: account.merchant_id }, 'group paired');
      return this.#reply(chatId, [
        `✅ ผูกกลุ่มนี้กับบัญชี "${account.label}" (${account.khqr_name}) แล้ว`,
        account.aba_connected_at ? 'บัญชีพร้อมรับเงินแล้ว' : NEXT_STEP[account.bank] ?? NEXT_STEP.ABA,
      ].join('\n'));
    } catch (err) {
      this.audit?.record({ action: 'telegram.pairing_failed', target: String(chatId), merchantId: null, details: { error: err.code ?? 'error' } });
      return this.#reply(chatId, `❌ ${err.message}`);
    }
  }

  /** A private chat: only "/start CODE" from the console's fee-report link is answered; anything else is ignored. */
  async #private(msg) {
    const m = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{16,64})\s*$/.exec(String(msg.text ?? '').trim());
    if (!m || !this.privateLinks) return undefined;
    const chatId = String(msg.chat.id);
    const now = Date.now();
    const recent = (this.#linkAttempts.get(chatId) ?? []).filter((t) => now - t < 3_600_000);
    recent.push(now);
    this.#linkAttempts.set(chatId, recent);
    if (recent.length > 10) return this.#reply(chatId, '❌ ลองบ่อยเกินไป รอ 1 ชั่วโมงแล้วลองใหม่');
    const from = msg.from ?? {};
    let linked = false;
    try {
      linked = await this.privateLinks.linkChat({
        chatId, code: m[1], name: [from.first_name, from.last_name].filter(Boolean).join(' ') || null, username: from.username ?? null,
      });
    } catch (err) {
      this.log.warn({ err: err.message }, 'private chat could not be linked');
    }
    const at = `${String(this.privateLinks.hour ?? 9).padStart(2, '0')}:00`;
    return this.#reply(chatId, linked
      ? `✅ เชื่อมแล้ว บอทจะส่งรายงานค่าธรรมเนียมรายวันและรายเดือนให้ที่แชตนี้ทุกวันเวลา ${at}`
      : '❌ ลิงก์นี้หมดอายุหรือใช้ไปแล้ว สร้างลิงก์ใหม่ในหน้าค่าธรรมเนียมของ console');
  }

  /** The bot itself was added to or removed from a group (Telegram's my_chat_member update). */
  async #membership(m) {
    if (!this.#isMe(m.new_chat_member?.user?.id)) return undefined;
    if (!['group', 'supergroup', 'channel'].includes(m.chat?.type)) return undefined; // private chats: anyone can block a bot
    const inGroup = (s) => ['member', 'administrator', 'creator', 'restricted'].includes(s);
    const now = m.new_chat_member.status;
    const was = m.old_chat_member?.status;
    let action = null;
    if (!inGroup(was) && inGroup(now)) action = 'telegram.bot_added';
    else if (inGroup(was) && (now === 'left' || now === 'kicked')) action = 'telegram.bot_removed';
    if (!action) return undefined;
    const chatId = String(m.chat.id);
    const link = await this.merchants.resolveChat(chatId).catch(() => null);
    if (action === 'telegram.bot_removed' && link) {
      this.log.warn({ chatId, account: link.accountId }, 'bot was removed from a linked group: payments there are no longer read');
    }
    this.audit?.record({ // not awaited: logging must not hold up the ABA messages behind it
      action, target: chatId, merchantId: link?.merchantId ?? null,
      details: { title: m.chat.title ?? null, by: m.from?.id != null ? String(m.from.id) : null },
    });
    return undefined;
  }

  async #handle(update) {
    if (update.my_chat_member) return this.#membership(update.my_chat_member);
    const msg = update.message ?? update.channel_post;
    if (!msg?.chat) return undefined;
    const chatId = String(msg.chat.id);
    const isGroup = ['group', 'supergroup', 'channel'].includes(msg.chat.type);
    if (!isGroup) return msg.chat.type === 'private' ? this.#private(msg) : undefined;
    const link = await this.merchants.resolveChat(chatId);

    if (msg.migrate_to_chat_id && link) {
      this.log.warn({ chatId, newChatId: String(msg.migrate_to_chat_id), account: link.accountId },
        'linked group was upgraded to a supergroup: link the new group again with a pairing code');
    }
    const joined = msg.new_chat_members ?? [];
    if (joined.some((m) => this.#isMe(m.id)) && !link) {
      // groups created by the platform are linked a moment after the bot joins: only greet if still unlinked
      setTimeout(async () => {
        this.merchants.invalidate?.();
        if (!(await this.merchants.resolveChat(chatId).catch(() => null))) {
          await this.#reply(chatId, `สวัสดี! ผูกกลุ่มนี้กับบัญชีธนาคารของร้าน: สร้างรหัสในหน้า console แล้วพิมพ์ /pair${this.me?.username ? `@${this.me.username}` : ''} รหัส ในกลุ่มนี้`);
        }
      }, 5000).unref();
    }
    const linkBank = link ? link.bank ?? 'ABA' : null; // the account's bank (a link without one is an ABA account)
    if (link && joined.some((m) => this.#bankOf(m) === linkBank)) {
      if (await this.merchants.markAbaConnected(chatId)) {
        await this.#reply(chatId, `✅ เชื่อมแจ้งเตือน ${bankName(linkBank)} กับกลุ่มนี้แล้ว บัญชีพร้อมรับเงิน`);
      }
    }

    const text = msg.text ?? msg.caption;
    if (!text) return undefined;
    const pair = /^\/pair(?:@\w+)?\s+([A-Za-z0-9-]{4,20})\s*$/i.exec(text.trim());
    if (pair) return this.#pair(chatId, msg.chat.title, pair[1]);

    // Only the banks' bots themselves are trusted; people can type or forward look-alike texts into the group.
    const sender = msg.from ?? msg.sender_chat ?? null;
    const bank = this.#bankOf(sender);
    const forwarded = Boolean(msg.forward_origin || msg.forward_date);
    if (!bank || forwarded) {
      if (link && looksLikeBank(text)) {
        this.state.ignoredUntrusted++;
        this.log.warn({ chatId, senderId: String(sender?.id ?? ''), forwarded }, 'bank-looking message from an untrusted sender was ignored');
      }
      return undefined;
    }

    this.state.received++;
    if (link && bank === linkBank) {
      const connectedKey = `${chatId}:${link.accountId}`; // a group linked to another account connects that one too
      if (!this.#connected.has(connectedKey)) {
        this.#connected.add(connectedKey);
        await this.merchants.markAbaConnected(chatId);
      }
      if (Date.now() - (this.#touched.get(link.accountId) ?? 0) > 60_000) {
        this.#touched.set(link.accountId, Date.now());
        this.merchants.touchNotification(link.accountId).catch(() => {});
      }
    } else if (link) {
      this.log.warn({ chatId, account: link.accountId, bank, accountBank: linkBank },
        'another bank\'s bot posted in this account\'s group (stored, flagged bank_mismatch, never matched automatically)');
    } else {
      this.state.unrouted++;
      this.log.warn({ chatId, title: msg.chat.title, bank }, 'bank notification in a group that is not linked to any account (stored as unrouted)');
    }
    const stored = this.pipeline.submit({
      text,
      receivedAt: new Date(msg.date * 1000),
      source: 'telegram_bot',
      tgChatId: chatId,
      tgMessageId: msg.message_id,
      merchantId: link?.merchantId ?? null,
      accountId: link?.accountId ?? null,
      expectedName: link?.khqrName ?? null,
      bank,
      expectedBank: linkBank,
      expectedAccounts: link?.accountNumbers ?? null,
    });
    stored.catch(() => {}); // awaited (and its failure handled) by the caller together with the batch
    return { stored };
  }
}
