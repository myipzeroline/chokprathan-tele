import { setTimeout as delay } from 'node:timers/promises';
import { formatMoney, fromCents, toCents } from './money.js';

const REASONS = {
  paid_full_price: 'จ่ายราคาเต็ม ไม่ใช่ยอดที่ระบบกำหนด',
  amount_mismatch: 'ยอดไม่ตรงกับ order',
  double_payment: 'order นี้จ่ายไปแล้ว (อาจโอนซ้ำ)',
  late_payment: 'จ่ายหลัง QR หมดอายุหรือหลังยกเลิก',
  paid_before_order: 'เงินเข้าก่อนสร้าง order',
  no_order: 'ไม่มี order ที่เกี่ยวข้อง',
};

/**
 * Sends short messages to the shop staff's Telegram chat (one at a time, never throws).
 * Telegram lets a bot post only ~20 messages/minute in a group, so "paid" alerts arriving close
 * together are merged into one summary, and 429 answers are retried after retry_after.
 */
export class TelegramAlerts {
  #queue = Promise.resolve();
  #paid = [];
  #paidTimer = null;

  constructor({ api, chatId, logger, batchMs = 5000 }) {
    this.api = api;
    this.chatId = chatId;
    this.batchMs = batchMs;
    this.log = logger.child({ mod: 'alerts' });
  }

  send(text) {
    this.#queue = this.#queue.then(() => this.#deliver(text));
    return this.#queue;
  }

  async #deliver(text, attempt = 1) {
    try {
      await this.api.call('sendMessage', { chat_id: this.chatId, text, link_preview_options: { is_disabled: true } });
    } catch (err) {
      if (err.code === 429 && attempt <= 5) {
        await delay((err.retryAfter ?? 5) * 1000);
        return this.#deliver(text, attempt + 1);
      }
      this.log.warn({ err: err.message }, 'alert not sent');
    }
    return undefined;
  }

  paid(intent, tx) {
    this.#paid.push({ intent, tx });
    this.#paidTimer ??= setTimeout(() => this.#flushPaid(), this.batchMs);
  }

  /** Send whatever is waiting (used on shutdown). */
  async flush() {
    clearTimeout(this.#paidTimer);
    this.#flushPaid();
    await this.#queue;
  }

  #flushPaid() {
    this.#paidTimer = null;
    const items = this.#paid.splice(0);
    if (items.length === 1) this.send(this.#paidText(items[0].intent, items[0].tx));
    else if (items.length > 1) {
      const totals = new Map();
      for (const { intent } of items) totals.set(intent.currency, (totals.get(intent.currency) ?? 0) + toCents(intent.pay_amount));
      const sum = [...totals].map(([cur, cents]) => formatMoney(fromCents(cents), cur)).join(' + ');
      const lines = [`✅ ชำระแล้ว ${items.length} order (รวม ${sum})`];
      for (const { intent, tx } of items.slice(0, 15)) {
        lines.push(`• ${intent.order_ref} ${formatMoney(intent.pay_amount, intent.currency)} ${tx?.payer_name ?? ''}`.trim());
      }
      if (items.length > 15) lines.push(`… และอีก ${items.length - 15} order`);
      this.send(lines.join('\n'));
    }
  }

  #paidText(intent, tx) {
    return ([
      `✅ ชำระแล้ว: order ${intent.order_ref}`,
      `${formatMoney(intent.pay_amount, intent.currency)} (ราคา ${formatMoney(intent.amount, intent.currency)})`,
      tx ? `จาก ${tx.payer_name ?? '-'} ${tx.payer_account ? `(${tx.payer_account})` : ''}`.trim() : null,
      `Trx ${intent.trx_id}${intent.matched_by === 'manual' ? ' · จับคู่ด้วยมือ' : ''}`,
    ].filter(Boolean).join('\n'));
  }

  review({ transaction: tx, intent, reason }) {
    const lines = [
      '⚠️ เงินเข้าแต่จับคู่อัตโนมัติไม่ได้ (ต้องตรวจ)',
      `${formatMoney(tx.amount, tx.currency)} จาก ${tx.payer_name ?? '-'} ${tx.payer_account ? `(${tx.payer_account})` : ''}`.trim(),
      `Trx ${tx.trx_id}`,
      `สาเหตุที่น่าจะเป็น: ${REASONS[reason] ?? reason}`,
    ];
    if (intent) {
      lines.push(`order ที่ใกล้เคียง: ${intent.order_ref} (ต้องจ่าย ${formatMoney(intent.pay_amount, intent.currency)}, สถานะ ${intent.status})`);
      if (intent.status !== 'paid') {
        lines.push(`ถ้าใช่ order นี้: POST /api/payment-intents/${intent.order_ref}/match {"trx_id":"${tx.trx_id}"${reason === 'paid_full_price' ? '' : ',"force":true'}}`);
      }
    }
    return this.send(lines.join('\n'));
  }

  unparsed({ reason, text }) {
    return this.send(`❗ อ่านข้อความจาก ABA ไม่ออก (${reason}) ถูกเก็บใน aba_unparsed\n${String(text).slice(0, 300)}`);
  }

  webhookFailed(intent, err) {
    return this.send(`❗ ส่ง webhook แจ้ง order ${intent.order_ref} ไม่สำเร็จหลายครั้ง (${err.message}) ให้ตรวจระบบร้าน`);
  }
}
