import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { TelegramAlerts, reviewRouter, paidMessage, paidItem } from '../src/alerts.js';

const intent = (n, amount = '1.19') => ({ order_ref: `#${n}`, currency: 'USD', amount: '1.20', pay_amount: amount, trx_id: `T${n}`, matched_by: 'auto' });

/** Stand-in for TelegramOutbox: keeps what it was asked to queue (sending is the outbox's job). */
function fakeOutbox() {
  const added = [];
  return {
    added,
    async add(row) {
      added.push(row);
      return added.length;
    },
  };
}
/** What a group would read: paid rows rendered one by one, text rows as they are. */
const texts = (o) => o.added.map((r) => (r.kind === 'paid' ? paidMessage([r.body]) : r.body));
const logger = pino({ level: 'silent' });

test('paid notices are queued for their own group, as paid rows carrying the shop', async () => {
  const outbox = fakeOutbox();
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger });
  alerts.paid('-1001', { ...intent(1), merchant_id: 3 }, { payer_name: 'A' });
  alerts.paid(-1002, { ...intent(4), merchant_id: 6 }, { payer_name: 'D' });
  await alerts.flush();
  assert.deepEqual(outbox.added.map((r) => [r.chatId, r.kind, r.merchantId, r.body.order_ref]),
    [['-1001', 'paid', 3, '#1'], ['-1002', 'paid', 6, '#4']]);
});

test('paid notices waiting together read as one summary', () => {
  const text = paidMessage([
    paidItem(intent(1), { payer_name: 'A' }), paidItem(intent(2, '1.18'), { payer_name: 'B' }), paidItem(intent(3, '1.17'), { payer_name: 'C' }),
  ]);
  assert.match(text, /ชำระแล้ว 3 order \(รวม \$3\.54\)/);
  assert.match(text, /#2 \$1\.18 B/);
  const many = paidMessage(Array.from({ length: 17 }, (_, i) => paidItem(intent(i), { payer_name: 'P' })));
  assert.match(many, /^✅ ชำระแล้ว 17 order/);
  assert.equal(many.split('\n').filter((l) => l.startsWith('• ')).length, 15);
  assert.match(many, /… และอีก 2 order$/);
});

test('a single paid notice keeps the detailed format', () => {
  assert.match(paidMessage([paidItem(intent(7), { payer_name: 'SOK DARA', payer_account: '*123' })]),
    /order #7\n\$1\.19 \(ราคา \$1\.20\)\nจาก SOK DARA \(\*123\)\nTrx T7/);
  assert.doesNotMatch(paidMessage([paidItem(intent(8), null)]), /จาก/, 'no payment row: no payer line');
});

test('reviews and failures go to the platform chat only; no chat configured = nothing queued', async () => {
  const outbox = fakeOutbox();
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'X1', payer_name: 'P' }, intent: null, reason: 'unrouted', merchantName: null });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'X2' }, intent: null, reason: 'merchant_mismatch', merchantName: 'Shop A' });
  assert.deepEqual(outbox.added.map((m) => m.chatId), ['-100', '-100']);
  assert.match(texts(outbox)[0], /ยังไม่ได้ผูก/);
  assert.match(texts(outbox)[1], /ร้าน: Shop A/);

  const quiet = new TelegramAlerts({ outbox: fakeOutbox(), platformChatId: '', logger });
  await quiet.review({ transaction: { amount: '1.00', currency: 'USD', trx_id: 'X3' }, intent: null, reason: 'no_order' });
  assert.equal(quiet.outbox.added.length, 0);
});

test('repeated system notices are held back, then counted', async () => {
  const outbox = fakeOutbox();
  let now = 1_000_000;
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger, now: () => now });
  for (let i = 0; i < 5; i++) {
    alerts.systemThrottled('audit-failure', 'เขียน log ไม่สำเร็จ');
    now += 1000;
  }
  await alerts.flush();
  assert.equal(outbox.added.length, 1, 'one message for a burst');
  now += 300_000;
  alerts.systemThrottled('audit-failure', 'เขียน log ไม่สำเร็จ');
  await alerts.flush();
  assert.equal(outbox.added.length, 2);
  assert.match(texts(outbox)[1], /อีก 4 ครั้ง/);
  alerts.systemThrottled('other', 'อีกเรื่อง');
  await alerts.flush();
  assert.equal(outbox.added.length, 3, 'each kind has its own limit');
});

test('a suspended shop gets no Telegram messages; payments without a shop still alert', async () => {
  const outbox = fakeOutbox();
  const muted = new Set([5]);
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger, isMuted: async (id) => muted.has(id) });
  alerts.paid('-1005', { ...intent(1), merchant_id: 5 }, { payer_name: 'A' }); // suspended shop's group
  alerts.paid('-1006', { ...intent(2), merchant_id: 6 }, { payer_name: 'B' });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'S1', merchant_id: 5 }, intent: null, reason: 'no_order', merchantName: 'Muted' });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'U1', merchant_id: null }, intent: null, reason: 'unrouted' });
  await alerts.webhookFailed({ order_ref: '#9', merchant_id: 5 }, new Error('timeout'), 'Muted');
  await alerts.webhookFailed({ order_ref: '#10', merchant_id: 6 }, new Error('timeout'), 'Open');
  await alerts.flush();
  const got = outbox.added.map((m, i) => [m.chatId, texts(outbox)[i].split('\n')[0]]).sort();
  assert.deepEqual(got, [
    ['-100', '⚠️ เงินเข้าแต่จับคู่อัตโนมัติไม่ได้ (ต้องตรวจ)'],
    ['-100', '❗ ส่ง webhook แจ้ง order #10 ของร้าน Open ไม่สำเร็จหลายครั้ง (timeout)'],
    ['-1006', '✅ ชำระแล้ว: order #2'],
  ]);
  assert.match(texts(outbox).find((t) => t.startsWith('⚠️')), /Trx U1/);
});

test('unreadable messages name the bank they came from; review reasons cover the bank checks', async () => {
  const outbox = fakeOutbox();
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger });
  await alerts.unparsed({ reason: 'not_a_payment', text: 'Member sent 1/ A/B on 12-Sep-2022 at 18:40:31/FT22213H2KSC', bank: 'WOORI' });
  await alerts.unparsed({ reason: 'not_a_payment', text: 'Welcome to ABA notifications' });
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT1' }, intent: null, reason: 'bank_mismatch', merchantName: 'Shop A' });
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT2' }, intent: null, reason: 'account_mismatch', merchantName: 'Shop A' });
  const sent = texts(outbox);
  assert.match(sent[0], /^❗ อ่านข้อความจาก Woori ไม่ออก \(not_a_payment\) ถูกเก็บใน aba_unparsed/);
  assert.match(sent[1], /^❗ อ่านข้อความจาก ABA ไม่ออก/);
  assert.match(sent[2], /บอทของธนาคารอื่น/);
  assert.match(sent[3], /เลขบัญชีในแจ้งเตือนไม่ตรงกับ QR/);
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT3' }, intent: null, reason: 'receiver_unknown', merchantName: 'Shop A' });
  assert.match(texts(outbox)[4], /ไม่บอกชื่อหรือเลขบัญชีผู้รับ/);
});

// ---------- money that needs review: the shop is told in its own group ----------

const fakeShops = ({ alerts = 1, chat = -1001 } = {}) => ({
  getRow: async () => ({ name: 'Shop A' }),
  accountRow: async () => ({ tg_chat_id: chat, tg_alerts: alerts }),
});
const tx = (trx) => ({ trx_id: trx, amount: '9.97', currency: 'USD', merchant_id: 3, account_id: 7, payer_name: 'SOK DARA', payer_account: '*123' });

test('a payment that needs review is told to its shop\'s group with the reason; the platform chat skips those with no order', async () => {
  const outbox = fakeOutbox();
  const alerts = new TelegramAlerts({ outbox, platformChatId: '-100', logger });
  const route = reviewRouter({ alerts, merchants: fakeShops() });
  await route({ transaction: tx('T1'), intent: { order_ref: 'ORD-1' }, reason: 'double_payment' });
  await route({ transaction: tx('T2'), intent: null, reason: 'no_order', platform: false });
  const to = (chat) => outbox.added.filter((m) => m.chatId === chat).map((m) => m.body);
  assert.equal(to('-100').length, 1, 'the platform chat gets only the one with an order');
  assert.match(to('-100')[0], /ร้าน: Shop A/);
  const shop = to('-1001');
  assert.equal(shop.length, 2);
  assert.match(shop[0], /^⚠️ เงินเข้า \$9\.97 ยังไม่ได้ผูกกับ order\nจาก SOK DARA \(\*123\) · Trx T1\nสาเหตุ: order ORD-1 จ่ายไปแล้ว ลูกค้าอาจโอนซ้ำ\n/);
  assert.match(shop[1], /สาเหตุ: ไม่มี order ที่ตรงกับยอดนี้/);
  assert.equal(outbox.added.find((m) => m.chatId === '-1001').merchantId, 3);
});

test('no notice in the group when its notices are off or the shop is suspended', async () => {
  const outbox = fakeOutbox();
  const off = reviewRouter({ alerts: new TelegramAlerts({ outbox, platformChatId: '', logger }), merchants: fakeShops({ alerts: 0 }) });
  await off({ transaction: tx('T3'), intent: null, reason: 'late_payment' });
  const muted = new TelegramAlerts({ outbox, platformChatId: '', logger, isMuted: async () => true });
  await reviewRouter({ alerts: muted, merchants: fakeShops() })({ transaction: tx('T4'), intent: null, reason: 'late_payment' });
  assert.equal(outbox.added.length, 0);
});

test('a paid notice says when the money came after the QR expired', () => {
  assert.match(paidMessage([paidItem({ ...intent(9), matched_by: 'late' }, { payer_name: 'SOK DARA' })]), /Trx T9 · จ่ายหลัง QR หมดอายุ/);
});
