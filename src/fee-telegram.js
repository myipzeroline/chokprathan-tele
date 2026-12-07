import { randomToken, sha256hex } from './security.js';
import { formatMoney, toCents, fromCents } from './money.js';
import { userActor } from './audit.js';

const CODE_TTL_MS = 10 * 60_000;
const RETRY_MS = 15 * 60_000;
const SHOPS_LISTED = 15;
/** pf_settings rows: the linked private chat, the one-time link code (hashed), the last day a report went out. */
const KEYS = { chat: 'fee_tg_chat', code: 'fee_tg_code', last: 'fee_tg_last_day' };

/** Errors carry a code; the console turns them into its own (Thai) messages. */
const refuse = (code, message) => Object.assign(new Error(message), { code });
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const SHORT_DAY = new Intl.DateTimeFormat('th-TH-u-ca-gregory', { day: 'numeric', month: 'short', timeZone: 'UTC' });
/** "฿1,894.12" */
const formatBaht = (n) => `฿${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** "14 พ.ย." */
const shortDay = (day) => SHORT_DAY.format(new Date(`${day}T12:00:00Z`));

/**
 * The superadmin's own fee report in Telegram: the platform bot sends it to the superadmin's private chat every day
 * at `hour` (local time): yesterday's fees, and the month of yesterday up to yesterday (on the 1st: the whole month
 * before), per currency, with each shop. Bots may only write to people who started them, so the superadmin links
 * the chat by opening a one-time t.me link from the console and pressing Start.
 */
export class FeeTelegram {
  #lastDay = null;
  #retryAt = 0;

  /** fx: exchange rates to baht (FxRates); with them the totals also show their sum in baht. */
  constructor({ pool, tables, reports, api = null, botUsername = () => null, tzOffsetMinutes, logger, audit = null, hour = 9, fx = null }) {
    this.fx = fx;
    this.pool = pool;
    this.t = tables;
    this.reports = reports;
    this.api = api;
    this.botUsername = botUsername;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'fee-telegram' });
    this.audit = audit;
    this.hour = hour;
  }

  async #get(name) {
    const [row] = await this.pool.query(`SELECT value FROM ${this.t.settings} WHERE name = ?`, [name]);
    return row?.value ?? null;
  }

  async #set(name, value) {
    await this.pool.query(`INSERT INTO ${this.t.settings} (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`, [name, value]);
  }

  async #json(name) {
    try {
      return JSON.parse((await this.#get(name)) ?? 'null');
    } catch {
      return null;
    }
  }

  #local(now) {
    const d = new Date(now.getTime() + this.tz * 60_000);
    return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
  }

  /** What the console shows. ready: the bot runs, so a link can be made and reports can go out. */
  async status() {
    const [chat, last] = await Promise.all([this.#json(KEYS.chat), this.#get(KEYS.last)]);
    return {
      linked: Boolean(chat), name: chat?.name ?? null, username: chat?.username ?? null, linked_at: chat?.linked_at ?? null,
      last_sent_day: last, hour: this.hour, bot: this.botUsername() ?? null, ready: Boolean(this.api && this.botUsername()),
    };
  }

  /** A link that opens the bot (valid 10 minutes, once): pressing Start there links that private chat. */
  async createLink() {
    const bot = this.botUsername();
    if (!this.api || !bot) throw refuse('bot_off', 'the Telegram bot is not running');
    const code = randomToken(24);
    const expiresAt = Date.now() + CODE_TTL_MS;
    await this.#set(KEYS.code, JSON.stringify({ hash: sha256hex(code), expires_at: expiresAt }));
    return { url: `https://t.me/${bot}?start=${code}`, expires_at: new Date(expiresAt).toISOString() };
  }

  /**
   * The bot got "/start CODE" in a private chat. Links that chat when the code is the current, unexpired one; the
   * code is taken in one statement, so it links one chat at most.
   */
  async linkChat({ chatId, code, name = null, username = null }) {
    const raw = await this.#get(KEYS.code);
    let saved = null;
    try {
      saved = JSON.parse(raw ?? 'null');
    } catch { /* no code */ }
    if (!saved || !(saved.expires_at > Date.now()) || saved.hash !== sha256hex(String(code))) return false;
    const taken = await this.pool.query(`DELETE FROM ${this.t.settings} WHERE name = ? AND value = ?`, [KEYS.code, raw]);
    if (!taken.affectedRows) return false;
    await this.#set(KEYS.chat, JSON.stringify({ id: String(chatId), name, username, linked_at: new Date().toISOString() }));
    // fee.* rows are shown to the superadmin only (console-logs.js)
    await this.audit?.record({ action: 'fee.telegram_linked', merchantId: null, target: String(chatId), details: { name, username } });
    this.log.info({ chatId: String(chatId) }, 'fee report chat linked');
    return true;
  }

  async unlink(actor) {
    const chat = await this.#json(KEYS.chat);
    await this.pool.query(`DELETE FROM ${this.t.settings} WHERE name IN (?, ?)`, [KEYS.chat, KEYS.code]);
    if (chat) await this.audit?.record({ actor: userActor(actor), action: 'fee.telegram_unlinked', merchantId: null, target: chat.id });
    return { linked: false };
  }

  /** Fee reports of [from, to], one per currency with payments (USD first). */
  async #sums(from, to) {
    const first = await this.reports.reportFees({ from, to });
    const others = await Promise.all(first.currencies.filter((c) => c !== first.currency)
      .map((currency) => this.reports.reportFees({ from, to, currency })));
    return [first, ...others].filter((d) => d.totals.received.count > 0);
  }

  /**
   * One part of the report: "<label>: $0.28 · ៛200", then a line per shop with a fee ("• Shop A $0.24 · ៛200"),
   * most fees first. Fees only: no counts or amounts received (the user asked for it short). Suspended shops are left
   * out, lines and totals (the user: no Telegram for them).
   */
  #part(label, reports, thb = null) {
    const list = reports.map((d) => ({ currency: d.currency, rows: d.rows.filter((r) => r.status !== 'suspended' && r.received.count > 0) }))
      .filter((d) => d.rows.length);
    if (!list.length) return [`${label}: ไม่มีเงินเข้า`];
    const fees = (byCurrency) => list.filter((d) => byCurrency.has(d.currency)).map((d) => formatMoney(byCurrency.get(d.currency), d.currency)).join(' · ');
    const shops = new Map();
    for (const d of list) {
      for (const r of d.rows) {
        if (!(Number(r.received.fee) > 0)) continue;
        if (!shops.has(r.id)) shops.set(r.id, { name: r.name, fees: new Map() });
        shops.get(r.id).fees.set(d.currency, r.received.fee);
      }
    }
    const order = list.map((d) => d.currency); // USD first
    const sorted = [...shops.values()].sort((a, b) => {
      for (const cur of order) {
        const diff = Number(b.fees.get(cur) ?? 0) - Number(a.fees.get(cur) ?? 0);
        if (diff) return diff;
      }
      return a.name.localeCompare(b.name);
    });
    const totals = new Map(list.map((d) => [d.currency, fromCents(d.rows.reduce((sum, r) => sum + toCents(r.received.fee), 0))]));
    // the totals together in baht (only when every currency here has a rate)
    const baht = thb && [...totals].every(([cur]) => thb[cur] > 0)
      ? [...totals].reduce((sum, [cur, fee]) => sum + (toCents(fee) / 100) * thb[cur], 0) : null;
    const out = [`${label}: ${fees(totals)}${baht == null ? '' : ` ≈ ${formatBaht(baht)}`}`];
    for (const shop of sorted.slice(0, SHOPS_LISTED)) out.push(`• ${shop.name} ${fees(shop.fees)}`);
    if (sorted.length > SHOPS_LISTED) out.push(`• และอีก ${sorted.length - SHOPS_LISTED} ร้าน`);
    return out;
  }

  /**
   * The report sent on local day `today`: yesterday, and yesterday's month up to yesterday ("เดือนนี้"; on the 1st it
   * is the whole month before: "เดือนที่แล้ว").
   */
  async message(today) {
    const day = addDays(today, -1);
    const monthFrom = `${day.slice(0, 7)}-01`;
    const [daily, monthly] = await Promise.all([this.#sums(day, day), this.#sums(monthFrom, day)]);
    const monthLabel = `${day.slice(0, 7) === today.slice(0, 7) ? 'เดือนนี้' : 'เดือนที่แล้ว'} ${monthFrom === day ? shortDay(day) : `1–${shortDay(day)}`}`;
    // baht at today's rate (the user: totals in baht too); without rates the report still goes out
    const thb = this.fx ? await this.fx.toThb() : null;
    const lines = ['📊 ค่าธรรมเนียม', '', ...this.#part(`เมื่อวาน ${shortDay(day)}`, daily, thb), '', ...this.#part(monthLabel, monthly, thb)];
    if (monthly.some((d) => d.rows.some((r) => r.status !== 'suspended' && r.no_fee_count > 0))) lines.push('', '⚠️ มีเงินเข้าที่ยังไม่คิดค่าธรรมเนียม กด "คำนวณย้อนหลัง" ในหน้าค่าธรรมเนียม');
    const used = new Set([...daily, ...monthly].filter((d) => d.rows.some((r) => r.status !== 'suspended' && r.received.count > 0)).map((d) => d.currency));
    if (thb && used.size) {
      const rate = [`1 USD = ${thb.USD.toFixed(2)} บาท`, ...(used.has('KHR') && thb.KHR ? [`1,000 KHR = ${(thb.KHR * 1000).toFixed(2)} บาท`] : [])];
      lines.push('', `อัตรา ${rate.join(' · ')}`);
    } else if (this.fx && !thb && used.size) {
      lines.push('', '(ไม่มียอดบาท: ดึงอัตราแลกเปลี่ยนไม่สำเร็จ)');
    }
    return lines.join('\n');
  }

  async #send(chatId, text) {
    await this.api.call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } });
  }

  /** The console's "send now": today's report to the linked chat (a Telegram error is thrown as it is). */
  async sendNow(now = new Date()) {
    const chat = await this.#json(KEYS.chat);
    if (!chat) throw refuse('not_linked', 'no chat is linked');
    if (!this.api) throw refuse('bot_off', 'the Telegram bot is not running');
    await this.#send(chat.id, await this.message(this.#local(now).day));
    return { sent: true };
  }

  /**
   * Called every minute: at or after the hour (local time), once per local day (kept in the database, so a restart
   * does not send it twice), when a chat is linked. A failed send is tried again 15 minutes later.
   */
  async tick(now = new Date()) {
    if (!this.api) return false;
    const { day, hour } = this.#local(now);
    if (this.#lastDay === day || hour < this.hour || now.getTime() < this.#retryAt) return false;
    try {
      const chat = await this.#json(KEYS.chat);
      if (!chat) return false;
      if ((await this.#get(KEYS.last)) === day) {
        this.#lastDay = day;
        return false;
      }
      await this.#send(chat.id, await this.message(day));
      await this.#set(KEYS.last, day);
      this.#lastDay = day;
      this.log.info({ day }, 'fee report sent to Telegram');
      return true;
    } catch (err) {
      this.#retryAt = now.getTime() + RETRY_MS;
      this.log.warn({ err: err.message }, 'fee report not sent, trying again in 15 minutes');
      return false;
    }
  }
}
