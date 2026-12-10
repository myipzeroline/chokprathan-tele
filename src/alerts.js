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

/** The reason as the shop's staff read it in their group (with the order it is about); other reasons as above. */
const SHOP_REASONS = {
  double_payment: (ref) => `order ${ref} จ่ายไปแล้ว ลูกค้าอาจโอนซ้ำ`,
  late_payment: (ref) => `จ่ายหลัง QR ของ order ${ref} หมดอายุหรือถูกยกเลิก`,
  paid_full_price: (ref) => `ลูกค้าโอนราคาเต็ม ไม่ใช่ยอดใน QR ของ order ${ref}`,
  amount_mismatch: (ref) => `ยอดไม่ตรงกับ order ${ref}`,
  paid_before_order: (ref) => `เงินเข้าก่อนสร้าง order ${ref}`,
  no_order: () => 'ไม่มี order ที่ตรงกับยอดนี้ (ลูกค้าอาจโอนตรงเข้าบัญชี)',
};

/**
 * Where a payment that needs review is told: the platform chat (unless the matcher marked it platform: false), and
 * the Telegram group of the account the money went into when that group gets notices (tg_alerts) and the shop is
 * not suspended — the shop knows its customers and can link it in the console.
 */
export function reviewRouter({ alerts, merchants }) {
  return async (r) => {
    const tx = r.transaction;
    if (r.platform !== false) {
      const merchantName = tx.merchant_id ? (await merchants.getRow(tx.merchant_id).catch(() => null))?.name ?? null : null;
      await alerts.review({ ...r, merchantName });
    }
    if (tx.account_id == null) return;
    const account = await merchants.accountRow(tx.account_id, tx.merchant_id).catch(() => null);
    if (account?.tg_chat_id != null && account.tg_alerts) await alerts.reviewShop(String(account.tg_chat_id), r);
  };
}

/** What a paid notice needs to say (kept as JSON in the outbox until it is sent). */
export const paidItem = (intent, tx) => ({
  order_ref: intent.order_ref,
  pay_amount: intent.pay_amount,
  amount: intent.amount,
  currency: intent.currency,
  trx_id: intent.trx_id,
  matched_by: intent.matched_by ?? null,
  payer: tx ? { name: tx.payer_name ?? null, account: tx.payer_account ?? null } : null,
});

/** One message for the paid notices a group has waiting: the detailed one for a single order, else a summary. */
export function paidMessage(items) {
  if (items.length === 1) {
    const it = items[0];
    return [
      `✅ ชำระแล้ว: order ${it.order_ref}`,
      `${formatMoney(it.pay_amount, it.currency)} (ราคา ${formatMoney(it.amount, it.currency)})`,
      it.payer ? `จาก ${it.payer.name ?? '-'} ${it.payer.account ? `(${it.payer.account})` : ''}`.trim() : null,
      `Trx ${it.trx_id}${{ manual: ' · จับคู่ด้วยมือ', late: ' · จ่ายหลัง QR หมดอายุ' }[it.matched_by] ?? ''}`,
    ].filter(Boolean).join('\n');
  }
  const totals = new Map();
  for (const it of items) totals.set(it.currency, (totals.get(it.currency) ?? 0) + toCents(it.pay_amount));
  const sum = [...totals].map(([cur, cents]) => formatMoney(fromCents(cents), cur)).join(' + ');
  const lines = [`✅ ชำระแล้ว ${items.length} order (รวม ${sum})`];
  for (const it of items.slice(0, 15)) lines.push(`• ${it.order_ref} ${formatMoney(it.pay_amount, it.currency)} ${it.payer?.name ?? ''}`.trim());
  if (items.length > 15) lines.push(`… และอีก ${items.length - 15} order`);
  return lines.join('\n');
}

/**
 * Telegram messages: "paid" notices go to each account's own group (merchant staff), everything that needs
 * a decision goes to the platform admin chat (TG_ALERT_CHAT_ID). Nothing is sent from here: every message is queued
 * in the outbox (TelegramOutbox), which sends it, merges a group's waiting paid notices and survives restarts.
 * isMuted(merchantId): a shop whose messages are not sent at all (a suspended shop).
 */
export class TelegramAlerts {
  #pending = new Set();
  #throttled = new Map();

  constructor({ outbox, platformChatId = null, logger, throttleMs = 300_000, now = () => Date.now(), isMuted = async () => false }) {
    this.isMuted = isMuted;
    this.outbox = outbox;
    this.platformChatId = platformChatId || null;
    this.throttleMs = throttleMs;
    this.now = now;
    this.log = logger.child({ mod: 'alerts' });
  }

  #track(promise) {
    const p = Promise.resolve(promise).catch((err) => this.log.warn({ err: err.message }, 'alert not queued'));
    this.#pending.add(p);
    p.finally(() => this.#pending.delete(p));
    return p;
  }

  /** Queues a text message for a chat (the shop's id, when known, goes with it). */
  send(chatId, text, merchantId = null) {
    if (!chatId) return Promise.resolve();
    return this.#track(this.outbox.add({ chatId: String(chatId), merchantId, kind: 'text', body: text }));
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
    this.#track(this.#muted(intent?.merchant_id).then((muted) => (muted ? undefined
      : this.outbox.add({ chatId: String(chatId), merchantId: intent?.merchant_id ?? null, kind: 'paid', body: paidItem(intent, tx) }))));
  }

  /** Resolves once everything asked for so far is in the outbox (or failed to get there, logged). */
  async flush() {
    while (this.#pending.size) await Promise.all([...this.#pending]);
  }

  /** The shop's own group: money that came in but is not linked to an order yet, and why. */
  async reviewShop(chatId, { transaction: tx, intent, reason }) {
    if (!chatId || (await this.#muted(tx?.merchant_id))) return undefined;
    const why = SHOP_REASONS[reason] && (intent || reason === 'no_order') ? SHOP_REASONS[reason](intent?.order_ref) : REASONS[reason] ?? reason;
    return this.send(String(chatId), [
      `⚠️ เงินเข้า ${formatMoney(tx.amount, tx.currency)} ยังไม่ได้ผูกกับ order`,
      `จาก ${tx.payer_name ?? '-'}${tx.payer_account ? ` (${tx.payer_account})` : ''} · Trx ${tx.trx_id}`,
      `สาเหตุ: ${why}`,
      'ตรวจและผูกได้ในหน้า เงินเข้า > ต้องตรวจ',
    ].join('\n'), tx?.merchant_id ?? null);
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
    return this.send(this.platformChatId, lines.filter(Boolean).join('\n'), tx?.merchant_id ?? null);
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
