import { setTimeout as delay } from 'node:timers/promises';
import { formatMoney, fromCents, toCents } from './money.js';
import { bankName } from './banks.js';

const REASONS = {
  paid_full_price: 'จ่ายราคาเต็ม ไม่ใช่ยอดที่ระบบกำหนด',
  amount_mismatch: 'ยอดไม่ตรงกับ order',
  double_payment: 'order นี้จ่ายไปแล้ว (อาจโอนซ้ำ)',
  late_payment: 'จ่ายหลัง QR หมดอายุหรือหลังยกเลิก',
  paid_before_order: 'เงินเข้าก่อนสร้าง order',
  no_order: 'ไม่มี order ที่เกี่ยวข้อง',
  unrouted: 'เงินเข้าในกลุ่ม Telegram ที่ยังไม่ได้ผูกกับบัญชีใด',
  merchant_mismatch: 'ชื่อร้านในแจ้งเตือนไม่ตรงกับ QR ของบัญชีนี้ (ไม่จับคู่อัตโนมัติ)',
  bank_mismatch: 'แจ้งเตือนมาจากบอทของธนาคารอื่น ไม่ใช่ธนาคารของบัญชีนี้ (ไม่จับคู่อัตโนมัติ)',
  account_mismatch: 'เลขบัญชีในแจ้งเตือนไม่ตรงกับ QR ของบัญชีนี้ (ไม่จับคู่อัตโนมัติ)',
  receiver_unknown: 'แจ้งเตือนไม่บอกชื่อหรือเลขบัญชีผู้รับ ตรวจในแอปธนาคารก่อนว่าเงินเข้าบัญชีร้านจริง (ไม่จับคู่อัตโนมัติ)',
};

/**
 * Telegram messages: "paid" notices go to each account's own group (merchant staff), everything that needs
 * a decision goes to the platform admin chat (TG_ALERT_CHAT_ID). One queue per chat; Telegram lets a bot
 * post ~20 messages/minute in a group, so paid notices close together are merged and 429s are retried.
 * isMuted(merchantId): a shop whose messages are not sent at all (a suspended shop).
 */
export class TelegramAlerts {
  #queues = new Map();
  #paid = new Map();
  #throttled = new Map();
  #checks = new Set();

  constructor({ api, platformChatId = null, logger, batchMs = 5000, throttleMs = 300_000, now = () => Date.now(), isMuted = async () => false }) {
    this.isMuted = isMuted;
    this.api = api;
    this.platformChatId = platformChatId || null;
    this.batchMs = batchMs;
    this.throttleMs = throttleMs;
    this.now = now;
    this.log = logger.child({ mod: 'alerts' });
  }

  send(chatId, text) {
    if (!chatId) return Promise.resolve();
    const key = String(chatId);
    const next = (this.#queues.get(key) ?? Promise.resolve()).then(() => this.#deliver(key, text));
    this.#queues.set(key, next);
    return next;
  }

  async #deliver(chatId, text, attempt = 1) {
    try {
      await this.api.call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true } });
    } catch (err) {
      if (err.code === 429 && attempt <= 5) {
        await delay((err.retryAfter ?? 5) * 1000);
        return this.#deliver(chatId, text, attempt + 1);
      }
      this.log.warn({ err: err.message, chatId }, 'alert not sent');
    }
    return undefined;
  }

  /** A plain notice to the platform chat (log checkpoints, log write failures). */
  system(text) {
    if (this.platformChatId) this.send(this.platformChatId, text);
  }

  /**
   * A notice that can repeat in bursts (a database outage fails every log write): at most one per kind every
   * few minutes; the next one says how many were held back.
   */
  systemThrottled(kind, text) {
    const at = this.now();
    const last = this.#throttled.get(kind);
    if (last && at - last.at < this.throttleMs) {
      last.held++;
      return;
    }
    this.#throttled.set(kind, { at, held: 0 });
    this.system(last?.held ? `${text} (และอีก ${last.held} ครั้งก่อนหน้านี้)` : text);
  }

  /** Whether a shop's messages are held back (payments without a shop never are). */
  async #muted(merchantId) {
    if (merchantId == null) return false;
    try {
      return Boolean(await this.isMuted(merchantId));
    } catch {
      return false;
    }
  }

  paid(chatId, intent, tx) {
    if (!chatId) return;
    const check = this.#muted(intent?.merchant_id).then((muted) => {
      if (!muted) this.#queuePaid(String(chatId), intent, tx);
    });
    this.#checks.add(check);
    check.finally(() => this.#checks.delete(check));
  }

  #queuePaid(key, intent, tx) {
    let box = this.#paid.get(key);
    if (!box) {
      box = { items: [], timer: setTimeout(() => this.#flushPaid(key), this.batchMs) };
      this.#paid.set(key, box);
    }
    box.items.push({ intent, tx });
  }

  async flush() {
    await Promise.all([...this.#checks]);
    for (const [key, box] of this.#paid) {
      clearTimeout(box.timer);
      this.#flushPaid(key);
    }
    await Promise.all([...this.#queues.values()]);
  }

  #flushPaid(key) {
    const box = this.#paid.get(key);
    this.#paid.delete(key);
    const items = box?.items ?? [];
    if (items.length === 1) this.send(key, this.#paidText(items[0].intent, items[0].tx));
    else if (items.length > 1) {
      const totals = new Map();
      for (const { intent } of items) totals.set(intent.currency, (totals.get(intent.currency) ?? 0) + toCents(intent.pay_amount));
      const sum = [...totals].map(([cur, cents]) => formatMoney(fromCents(cents), cur)).join(' + ');
      const lines = [`✅ ชำระแล้ว ${items.length} order (รวม ${sum})`];
      for (const { intent, tx } of items.slice(0, 15)) {
        lines.push(`• ${intent.order_ref} ${formatMoney(intent.pay_amount, intent.currency)} ${tx?.payer_name ?? ''}`.trim());
      }
      if (items.length > 15) lines.push(`… และอีก ${items.length - 15} order`);
      this.send(key, lines.join('\n'));
    }
  }

  #paidText(intent, tx) {
    return [
      `✅ ชำระแล้ว: order ${intent.order_ref}`,
      `${formatMoney(intent.pay_amount, intent.currency)} (ราคา ${formatMoney(intent.amount, intent.currency)})`,
      tx ? `จาก ${tx.payer_name ?? '-'} ${tx.payer_account ? `(${tx.payer_account})` : ''}`.trim() : null,
      `Trx ${intent.trx_id}${intent.matched_by === 'manual' ? ' · จับคู่ด้วยมือ' : ''}`,
    ].filter(Boolean).join('\n');
  }

  async review({ transaction: tx, intent, reason, merchantName = null }) {
    if (await this.#muted(tx?.merchant_id)) return undefined;
    const lines = [
      '⚠️ เงินเข้าแต่จับคู่อัตโนมัติไม่ได้ (ต้องตรวจ)',
      merchantName ? `ร้าน: ${merchantName}` : null,
      `${formatMoney(tx.amount, tx.currency)} จาก ${tx.payer_name ?? '-'} ${tx.payer_account ? `(${tx.payer_account})` : ''}`.trim(),
      `Trx ${tx.trx_id}`,
      `สาเหตุที่น่าจะเป็น: ${REASONS[reason] ?? reason}`,
      intent ? `order ที่ใกล้เคียง: ${intent.order_ref} (ต้องจ่าย ${formatMoney(intent.pay_amount, intent.currency)}, สถานะ ${intent.status})` : null,
      'ตรวจและผูกรายการได้ที่หน้า admin',
    ];
    return this.send(this.platformChatId, lines.filter(Boolean).join('\n'));
  }

  unparsed({ reason, text, bank = 'ABA' }) {
    return this.send(this.platformChatId, `❗ อ่านข้อความจาก ${bankName(bank)} ไม่ออก (${reason}) ถูกเก็บใน aba_unparsed\n${String(text).slice(0, 300)}`);
  }

  async webhookFailed(intent, err, merchantName = null) {
    if (await this.#muted(intent?.merchant_id)) return undefined;
    return this.send(this.platformChatId,
      `❗ ส่ง webhook แจ้ง order ${intent.order_ref}${merchantName ? ` ของร้าน ${merchantName}` : ''} ไม่สำเร็จหลายครั้ง (${err.message})`);
  }
}
