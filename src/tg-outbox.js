import crypto from 'node:crypto';
import { dbTimeToIso } from './time.js';

/** Telegram allows 4096 characters per message; longer texts are cut, never rejected. */
export const MAX_TEXT = 4000;

const DEFAULTS = {
  chatGapMs: 3000, // per group: at most one message per 3 s (Telegram: ~20 messages a minute in one group)
  perSecond: 20, // all groups together (Telegram: ~30 a second per bot)
  concurrency: 8,
  maxAgeHours: 24, // a notice still waiting after this is expired, not sent
  keepDays: 14, // finished rows are deleted after this
  tickMs: 1000,
  claimSec: 60,
  backoffSec: [2, 5, 10, 20, 30, 60], // network errors, timeouts, Telegram 5xx: per group, by failures in a row
};
const BLOCKED_SEC = 300; // the bot cannot post in the group (kicked, no rights, chat gone): try again every 5 minutes
const UNAUTHORIZED_SEC = 60; // the token is refused: nothing is sent for a minute
const KEEP_ERRORS = 30;
/** What the superadmin's "test" button posts in a group. */
export const TEST_TEXT = '🔧 ทดสอบการส่งข้อความจากระบบ ไม่ต้องทำอะไร';
// Telegram's answers that mean "this bot cannot post in this chat now" (not a problem of the message itself)
const CHAT_BLOCKED = /chat not found|not enough rights|have no rights|need administrator rights|CHAT_WRITE_FORBIDDEN|CHAT_RESTRICTED|upgraded to a supergroup|bot is not a member|bot was kicked|bot was blocked|PEER_ID_INVALID|TOPIC_CLOSED/i;

/**
 * What a failed Bot API call means for the sender:
 *   rate_limited (429: wait retry_after), chat_blocked (403, or a 400 about the chat: pause that group),
 *   bad_request (another 400: this message can never be sent), unauthorized (401/404: the token is refused),
 *   transient (network, timeout, 5xx: try again soon).
 */
export function classifyTelegramError(err) {
  const code = Number(err?.code);
  if (code === 429) {
    const after = Number(err.retryAfter);
    return { kind: 'rate_limited', retryAfterSec: Number.isFinite(after) && after >= 0 && err.retryAfter != null ? after : 5 };
  }
  if (code === 401 || code === 404) return { kind: 'unauthorized' };
  if (code === 403) return { kind: 'chat_blocked' };
  if (code === 400) return { kind: CHAT_BLOCKED.test(String(err.message)) ? 'chat_blocked' : 'bad_request' };
  return { kind: 'transient' };
}

const cut = (text) => {
  const s = String(text ?? '');
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
};
const marks = (n) => Array(n).fill('?').join(', ');
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const num = (v) => Number(v ?? 0);
/** Whether getChatMember says the bot may post (a plain member may still be held back by the group's own settings). */
const canSend = (m) => (m.status === 'restricted' ? Boolean(m.can_send_messages) : ['creator', 'administrator', 'member'].includes(m.status));

/**
 * Every Telegram message the platform sends (paid notices and reviews in the shops' groups, the platform chat) is a
 * row in pf_tg_outbox until Telegram has it: a restart or a Telegram outage loses nothing. A pump sends what is due:
 * one message per group per round, made of the group's oldest notice — or, when that is a paid notice, of every
 * paid notice the group has waiting (render.paid merges them), so a busy group gets one summary instead of a flood.
 * Rows are claimed before sending, so two senders never send the same row (a crash = sent again after claimSec).
 * A failure never makes the pump sleep: it becomes a time to try again (next_at in the database, plus the group's
 * wait in memory), so one group's trouble never holds up another group.
 */
export class TelegramOutbox {
  #timer = null;
  #running = false;
  #again = false;
  #chats = new Map(); // chat id -> { lastSentAt, waitUntil, failures, lastError, lastErrorAt, kind }
  #errors = [];
  #pausedUntil = 0;
  #sentTimes = [];
  #lastExpire = 0;
  #lastCleanup = 0;

  /** render.paid(bodies) -> text of one message for the paid notices of a group (one body or several). */
  /** now: the clock for pacing and waits (tests pass their own); retry times in the database use its NOW(3). */
  constructor({ pool, tables, api, logger, render = {}, settings = {}, tzOffsetMinutes = 420, now = () => Date.now() }) {
    this.now = now;
    this.tz = tzOffsetMinutes;
    this.pool = pool;
    this.t = tables;
    this.api = api;
    this.render = { paid: (bodies) => bodies.map((b) => JSON.stringify(b)).join('\n'), ...render };
    this.s = { ...DEFAULTS, ...settings };
    this.log = logger.child({ mod: 'tg-outbox' });
  }

  /** Queues a message; resolves with its row id, or null when it could not be stored (logged). */
  async add({ chatId, merchantId = null, kind = 'text', body }) {
    try {
      const res = await this.pool.query(
        `INSERT INTO ${this.t.tgOutbox} (chat_id, merchant_id, kind, body) VALUES (?, ?, ?, ?)`,
        [String(chatId), merchantId, kind, kind === 'paid' ? JSON.stringify(body) : String(body)],
      );
      this.kick();
      return Number(res.insertId);
    } catch (err) {
      this.log.error({ err: err.message, chatId: String(chatId), kind }, 'Telegram message could not be queued');
      return null;
    }
  }

  start() {
    this.#timer = setInterval(() => this.kick(), this.s.tickMs);
    this.#timer.unref?.();
    this.kick();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Runs the pump now (only while started; tests call runOnce themselves). */
  kick() {
    if (!this.#timer) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    (async () => {
      try {
        do {
          this.#again = false;
          await this.runOnce();
        } while (this.#again);
      } catch (err) {
        this.log.error({ err: err.message }, 'Telegram sender round failed');
      } finally {
        this.#running = false;
      }
    })();
  }

  /** The last failures, newest first: { at, chat_id, kind, error }. */
  recentErrors() {
    return this.#errors.map((e) => ({ ...e }));
  }

  /**
   * Totals of the last day and one line per group (waiting, oldest waiting, last sent, and from memory: the wait
   * before the next try, failures in a row, the last error). Times are ISO strings or null.
   */
  async status() {
    const now = this.now();
    const toIso = (v) => dbTimeToIso(v, this.tz);
    const [t] = await this.pool.query(
      `SELECT SUM(status = 'pending') AS pending, MIN(CASE WHEN status = 'pending' THEN created_at END) AS oldest_pending_at,
              SUM(status = 'failed') AS failed, SUM(status = 'sent' AND sent_at > NOW(3) - INTERVAL 1 HOUR) AS sent_last_hour,
              MAX(sent_at) AS last_sent_at
         FROM ${this.t.tgOutbox} WHERE created_at > NOW(3) - INTERVAL 1 DAY`,
    );
    const perChat = await this.pool.query(
      `SELECT chat_id, SUM(status = 'pending') AS pending, MIN(CASE WHEN status = 'pending' THEN created_at END) AS oldest_pending_at,
              MAX(sent_at) AS last_sent_at
         FROM ${this.t.tgOutbox} WHERE created_at > NOW(3) - INTERVAL ? DAY GROUP BY chat_id`,
      [this.s.keepDays],
    );
    const chats = new Map(perChat.map((r) => [String(r.chat_id), {
      chat_id: String(r.chat_id), pending: num(r.pending), oldest_pending_at: toIso(r.oldest_pending_at), last_sent_at: toIso(r.last_sent_at),
    }]));
    for (const id of this.#chats.keys()) {
      if (!chats.has(id)) chats.set(id, { chat_id: id, pending: 0, oldest_pending_at: null, last_sent_at: null });
    }
    for (const c of chats.values()) {
      const m = this.#chats.get(c.chat_id);
      Object.assign(c, {
        wait_until: m && m.waitUntil > now ? iso(m.waitUntil) : null,
        failures: m?.failures ?? 0,
        last_error: m?.lastError ?? null,
        last_error_at: iso(m?.lastErrorAt),
        last_error_kind: m?.kind ?? null,
      });
    }
    return {
      running: Boolean(this.#timer),
      pending: num(t?.pending),
      oldest_pending_at: toIso(t?.oldest_pending_at),
      failed: num(t?.failed),
      sent_last_hour: num(t?.sent_last_hour),
      last_sent_at: toIso(t?.last_sent_at),
      paused_until: this.#pausedUntil > now ? iso(this.#pausedUntil) : null,
      chats: [...chats.values()],
    };
  }

  /**
   * Superadmin: waiting and failed notices (of one group, or all) are due now, and the group's own backoff is lifted.
   * A wait Telegram asked for (429) still holds: sending before it only earns a longer one. Returns the rows.
   */
  async retry({ chatId = null } = {}) {
    const one = chatId != null;
    const res = await this.pool.query(
      `UPDATE ${this.t.tgOutbox} SET status = 'pending', next_at = NOW(3)
        WHERE status IN ('pending', 'failed') AND created_at > NOW(3) - INTERVAL ? HOUR
          AND (claim_until IS NULL OR claim_until < NOW(3))${one ? ' AND chat_id = ?' : ''}`,
      [this.s.maxAgeHours, ...(one ? [String(chatId)] : [])],
    );
    for (const [id, c] of this.#chats) {
      if (one && id !== String(chatId)) continue;
      if (c.kind !== 'rate_limited') {
        c.waitUntil = 0;
        c.failures = 0;
      }
    }
    this.kick();
    return res.affectedRows;
  }

  /** Superadmin: waiting notices (of one group, or all) are dropped and never sent. Returns the rows. */
  async drop({ chatId = null } = {}) {
    const one = chatId != null;
    const res = await this.pool.query(
      `UPDATE ${this.t.tgOutbox} SET status = 'dropped', claim_token = NULL, claim_until = NULL
        WHERE status = 'pending'${one ? ' AND chat_id = ?' : ''}`,
      one ? [String(chatId)] : [],
    );
    return res.affectedRows;
  }

  /**
   * Superadmin: asks Telegram what the bot is in a group and posts a test message there right away (not queued),
   * so the console shows Telegram's own answer.
   */
  async test(chatId, { botId = null } = {}) {
    const chat = String(chatId);
    let member;
    try {
      if (botId == null) throw new Error('the bot has not connected to Telegram yet');
      const m = await this.api.call('getChatMember', { chat_id: chat, user_id: Number(botId) });
      member = { status: m.status, can_send: canSend(m) };
    } catch (err) {
      member = { error: String(err.message) };
    }
    let send;
    try {
      const res = await this.api.call('sendMessage', { chat_id: chat, text: TEST_TEXT, link_preview_options: { is_disabled: true } });
      send = { ok: true, message_id: res?.message_id ?? null };
    } catch (err) {
      send = { ok: false, error: String(err.message), kind: classifyTelegramError(err).kind };
    }
    return { member, send };
  }

  #chat(chatId) {
    let c = this.#chats.get(chatId);
    if (!c) {
      c = { lastSentAt: 0, waitUntil: 0, failures: 0, lastError: null, lastErrorAt: null, kind: null };
      this.#chats.set(chatId, c);
    }
    return c;
  }

  /** Whether a group may get a message now (its own wait and pace, the token pause). */
  #mayPost(chatId, now) {
    const c = this.#chat(chatId);
    return now >= this.#pausedUntil && now >= c.waitUntil && now - c.lastSentAt >= this.s.chatGapMs;
  }

  /** Takes one of this second's sends, if any is left: its time (give it back with #refundSend), or null. */
  #takeSend(now) {
    while (this.#sentTimes.length && now - this.#sentTimes[0] >= 1000) this.#sentTimes.shift();
    if (this.#sentTimes.length >= this.s.perSecond) return null;
    this.#sentTimes.push(now);
    return now;
  }

  /** A send that never reached Telegram (rows taken by another sender, a message that cannot be built). */
  #refundSend(slot) {
    const i = this.#sentTimes.indexOf(slot);
    if (i >= 0) this.#sentTimes.splice(i, 1);
  }

  async #housekeeping(now) {
    if (now - this.#lastExpire >= 60_000) {
      this.#lastExpire = now;
      const res = await this.pool.query(
        `UPDATE ${this.t.tgOutbox} SET status = 'expired', claim_token = NULL, claim_until = NULL
          WHERE status = 'pending' AND created_at < NOW(3) - INTERVAL ? HOUR`,
        [this.s.maxAgeHours],
      );
      if (res.affectedRows) this.log.warn({ rows: res.affectedRows, hours: this.s.maxAgeHours }, 'Telegram messages waited too long and were not sent');
    }
    if (now - this.#lastCleanup >= 3_600_000) {
      this.#lastCleanup = now;
      await this.pool.query(
        `DELETE FROM ${this.t.tgOutbox} WHERE status <> 'pending' AND created_at < NOW(3) - INTERVAL ? DAY LIMIT 5000`,
        [this.s.keepDays],
      );
    }
  }

  /** One round: at most one message per group. Resolves with the number of messages Telegram accepted. */
  async runOnce() {
    const now = this.now();
    await this.#housekeeping(now);
    if (now < this.#pausedUntil) return 0;
    const due = await this.pool.query(
      `SELECT id, chat_id, kind FROM ${this.t.tgOutbox}
        WHERE status = 'pending' AND next_at <= NOW(3) AND (claim_until IS NULL OR claim_until < NOW(3))
        ORDER BY id LIMIT 1000`,
    );
    const byChat = new Map();
    for (const r of due) {
      const key = String(r.chat_id);
      if (!byChat.has(key)) byChat.set(key, []);
      byChat.get(key).push(r);
    }
    const batches = [];
    for (const [chatId, list] of byChat) {
      if (!this.#mayPost(chatId, now)) continue;
      const first = list[0];
      batches.push({ chatId, ids: (first.kind === 'paid' ? list.filter((r) => r.kind === 'paid') : [first]).map((r) => r.id) });
    }
    let sent = 0;
    await Promise.all(Array.from({ length: Math.min(this.s.concurrency, batches.length) }, async () => {
      while (batches.length) {
        const at = this.now();
        const slot = at < this.#pausedUntil ? null : this.#takeSend(at);
        if (!slot) return; // the rest waits for the next round
        if (await this.#send(batches.shift(), slot)) sent++;
      }
    }));
    return sent;
  }

  /** The rows of `ids` this sender now holds (another sender may have taken some first), oldest first. */
  async #claim(ids) {
    const token = crypto.randomBytes(8).toString('hex');
    await this.pool.query(
      `UPDATE ${this.t.tgOutbox} SET claim_token = ?, claim_until = NOW(3) + INTERVAL ? SECOND
        WHERE id IN (${marks(ids.length)}) AND status = 'pending' AND (claim_until IS NULL OR claim_until < NOW(3))`,
      [token, this.s.claimSec, ...ids],
    );
    const rows = await this.pool.query(
      `SELECT id, kind, body FROM ${this.t.tgOutbox} WHERE id IN (${marks(ids.length)}) AND claim_token = ? ORDER BY id`,
      [...ids, token],
    );
    return { token, rows };
  }

  async #send({ chatId, ids }, slot) {
    const { token, rows } = await this.#claim(ids);
    if (!rows.length) {
      this.#refundSend(slot);
      return false;
    }
    const mine = rows.map((r) => r.id);
    const chat = this.#chat(chatId);
    let text;
    try {
      text = cut(rows[0].kind === 'paid' ? this.render.paid(rows.map((r) => JSON.parse(r.body))) : rows[0].body);
    } catch (err) {
      // a stored notice that cannot become a message never will: failed now, not tried again for a day
      this.#refundSend(slot);
      await this.#failed(chatId, chat, new Error(`the message could not be built: ${err.message}`), mine, token, { kind: 'bad_request' });
      return false;
    }
    chat.lastSentAt = this.now();
    try {
      const res = await this.api.call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } });
      chat.failures = 0;
      await this.pool.query(
        `UPDATE ${this.t.tgOutbox}
            SET status = 'sent', sent_at = NOW(3), attempts = attempts + 1, tg_message_id = ?, last_error = NULL,
                claim_token = NULL, claim_until = NULL
          WHERE id IN (${marks(mine.length)}) AND claim_token = ?`,
        [res?.message_id ?? null, ...mine, token],
      );
      return true;
    } catch (err) {
      await this.#failed(chatId, chat, err, mine, token);
      return false;
    }
  }

  /** Turns a failed send into a time to try again (or a failed row), never into a wait inside the pump. */
  async #failed(chatId, chat, err, ids, token, c = classifyTelegramError(err)) {
    const now = this.now();
    let waitSec = 0;
    if (c.kind !== 'bad_request') chat.failures++;
    if (c.kind === 'rate_limited') waitSec = c.retryAfterSec + 1;
    else if (c.kind === 'chat_blocked') waitSec = BLOCKED_SEC;
    else if (c.kind === 'unauthorized') {
      waitSec = UNAUTHORIZED_SEC;
      this.#pausedUntil = now + waitSec * 1000;
    } else if (c.kind === 'transient') waitSec = this.s.backoffSec[Math.min(chat.failures, this.s.backoffSec.length) - 1];
    if (c.kind !== 'bad_request' && c.kind !== 'unauthorized') chat.waitUntil = now + waitSec * 1000;
    const error = String(err.message).slice(0, 255);
    chat.lastError = error;
    chat.lastErrorAt = now;
    chat.kind = c.kind;
    this.#errors.unshift({ at: iso(now), chat_id: chatId, kind: c.kind, error });
    this.#errors.length = Math.min(this.#errors.length, KEEP_ERRORS);
    await this.pool.query(
      `UPDATE ${this.t.tgOutbox}
          SET status = ?, attempts = attempts + 1, last_error = ?, next_at = NOW(3) + INTERVAL ? SECOND,
              claim_token = NULL, claim_until = NULL
        WHERE id IN (${marks(ids.length)}) AND claim_token = ?`,
      [c.kind === 'bad_request' ? 'failed' : 'pending', error, waitSec, ...ids, token],
    );
    this.log.warn({ chatId, kind: c.kind, err: err.message, code: err.code ?? null, waitSec }, c.kind === 'bad_request'
      ? 'this message can never be sent (refused by Telegram, or it could not be built): marked failed'
      : 'Telegram message not sent, will try again');
  }
}
