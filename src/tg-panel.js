/** No answer from getUpdates for this long = reading is stuck (one long poll lasts at most 50 s). */
export const READ_STUCK_MS = 90_000;
/** A notice waiting this long = sending is stuck (normally a notice goes out within a few seconds). */
export const SEND_STUCK_MS = 120_000;

/**
 * The platform bot at a glance, for the console and for GET /health/telegram (an uptime monitor):
 *   reading: 'ok' | 'starting' (no answer yet, just started) | 'stuck' | 'stopped' (webhook / refused token) | 'off'
 *   sending: 'ok' | 'waiting' (notices queued, not late yet) | 'stuck' | 'off'
 * bot = TelegramBotCollector.status(), notices = TelegramOutbox.status().
 */
export function telegramHealth({ bot, notices, now = Date.now() }) {
  let reading = 'off';
  if (bot) {
    const lastOk = Date.parse(bot.lastPollOkAt ?? '') || 0;
    // the start, or the superadmin's last reconnect: a fresh chance to connect, with the same grace
    const since = Math.max(Date.parse(bot.startedAt ?? '') || now, Date.parse(bot.reconnectedAt ?? '') || 0);
    if (bot.fatal || !bot.polling) reading = 'stopped';
    else if (lastOk && now - lastOk <= READ_STUCK_MS) reading = 'ok';
    else if (lastOk < since && now - since <= READ_STUCK_MS) reading = 'starting';
    else reading = 'stuck';
  }
  let sending = 'off';
  if (notices) {
    const oldest = Date.parse(notices.oldest_pending_at ?? '') || 0;
    if (!notices.pending || !oldest) sending = 'ok';
    else sending = now - oldest > SEND_STUCK_MS ? 'stuck' : 'waiting';
  }
  return { ok: ['ok', 'starting'].includes(reading) && ['ok', 'waiting'].includes(sending), reading, sending };
}

/**
 * What the console's System page and the superadmin's buttons work with: the bot that reads the banks' messages
 * (TelegramBotCollector) and the queue of messages the platform sends (TelegramOutbox).
 */
export class TelegramPanel {
  constructor({ collector = null, outbox = null, platformChatId = null }) {
    this.collector = collector;
    this.outbox = outbox;
    this.platformChatId = platformChatId ? String(platformChatId) : null;
  }

  get enabled() {
    return Boolean(this.collector || this.outbox);
  }

  /** Bot state, notice totals and groups, health, and the last errors of both sides (newest first). */
  async status() {
    if (!this.enabled) return { enabled: false };
    const bot = this.collector?.status() ?? null;
    const notices = this.outbox ? await this.outbox.status() : null;
    const errors = [
      ...(this.collector?.recentErrors() ?? []).map((e) => ({ at: e.at, side: 'reading', what: e.where, chat_id: null, error: e.error })),
      ...(this.outbox?.recentErrors() ?? []).map((e) => ({ at: e.at, side: 'sending', what: e.kind, chat_id: e.chat_id, error: e.error })),
    ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
    return { enabled: true, bot, notices, health: telegramHealth({ bot, notices }), errors, platform_chat: this.platformChatId };
  }

  async health() {
    const s = await this.status();
    return s.enabled ? s.health : { ok: false, reading: 'off', sending: 'off' };
  }

  /** Reconnects the bot and sends every waiting or failed notice now (a Telegram 429 wait still holds). */
  async reconnect() {
    const bot = this.collector?.reconnect() ?? null;
    const retried = this.outbox ? await this.outbox.retry() : 0;
    return { bot, retried };
  }

  async retry(chatId = null) {
    return { rows: this.outbox ? await this.outbox.retry({ chatId }) : 0 };
  }

  async drop(chatId = null) {
    return { rows: this.outbox ? await this.outbox.drop({ chatId }) : 0 };
  }

  /** getChatMember + a test message in the group, with Telegram's own answers. */
  async test(chatId) {
    const botId = this.collector?.botId ?? this.collector?.me?.id ?? null;
    return this.outbox.test(chatId, { botId });
  }
}
