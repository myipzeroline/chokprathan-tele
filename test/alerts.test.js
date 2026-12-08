import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { TelegramAlerts, reviewRouter } from '../src/alerts.js';

const intent = (n, amount = '1.19') => ({ order_ref: `#${n}`, currency: 'USD', amount: '1.20', pay_amount: amount, trx_id: `T${n}`, matched_by: 'auto' });

function fakeApi({ rateLimitFirst = 0 } = {}) {
  const sent = [];
  let limited = rateLimitFirst;
  return {
    sent,
    async call(method, params) {
      if (limited > 0) {
        limited--;
        throw Object.assign(new Error('Too Many Requests: retry after 0'), { code: 429, retryAfter: 0 });
      }
      sent.push({ chat: params.chat_id, text: params.text });
      return true;
    },
  };
}
const logger = pino({ level: 'silent' });

test('paid alerts close together become one summary message per group', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger, batchMs: 50 });
  alerts.paid('-1001', intent(1), { payer_name: 'A' });
  alerts.paid('-1001', intent(2, '1.18'), { payer_name: 'B' });
  alerts.paid('-1001', intent(3, '1.17'), { payer_name: 'C' });
  alerts.paid('-1002', intent(4), { payer_name: 'D' }); // another merchant's group
  await delay(120);
  await alerts.flush();
  assert.equal(api.sent.length, 2);
  const first = api.sent.find((m) => m.chat === '-1001');
  assert.match(first.text, /ชำระแล้ว 3 order \(รวม \$3\.54\)/);
  assert.match(first.text, /#2 \$1\.18 B/);
  assert.match(api.sent.find((m) => m.chat === '-1002').text, /order #4/);
});

test('a single paid alert keeps the detailed format; 429 is retried, not dropped', async () => {
  const api = fakeApi({ rateLimitFirst: 2 });
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger, batchMs: 10 });
  alerts.paid('-1001', intent(7), { payer_name: 'SOK DARA', payer_account: '*123' });
  await delay(40);
  await alerts.flush();
  assert.equal(api.sent.length, 1);
  assert.match(api.sent[0].text, /order #7\n\$1\.19 \(ราคา \$1\.20\)\nจาก SOK DARA \(\*123\)\nTrx T7/);
});

test('reviews and failures go to the platform chat only; no chat configured = nothing sent', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'X1', payer_name: 'P' }, intent: null, reason: 'unrouted', merchantName: null });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'X2' }, intent: null, reason: 'merchant_mismatch', merchantName: 'Shop A' });
  assert.deepEqual(api.sent.map((m) => m.chat), ['-100', '-100']);
  assert.match(api.sent[0].text, /ยังไม่ได้ผูก/);
  assert.match(api.sent[1].text, /ร้าน: Shop A/);

  const quiet = new TelegramAlerts({ api: fakeApi(), platformChatId: '', logger });
  await quiet.review({ transaction: { amount: '1.00', currency: 'USD', trx_id: 'X3' }, intent: null, reason: 'no_order' });
  assert.equal(quiet.api.sent.length, 0);
});

test('repeated system notices are held back, then counted', async () => {
  const api = fakeApi();
  let now = 1_000_000;
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger, now: () => now });
  for (let i = 0; i < 5; i++) {
    alerts.systemThrottled('audit-failure', 'เขียน log ไม่สำเร็จ');
    now += 1000;
  }
  await alerts.flush();
  assert.equal(api.sent.length, 1, 'one message for a burst');
  now += 300_000;
  alerts.systemThrottled('audit-failure', 'เขียน log ไม่สำเร็จ');
  await alerts.flush();
  assert.equal(api.sent.length, 2);
  assert.match(api.sent[1].text, /อีก 4 ครั้ง/);
  alerts.systemThrottled('other', 'อีกเรื่อง');
  await alerts.flush();
  assert.equal(api.sent.length, 3, 'each kind has its own limit');
});

test('a suspended shop gets no Telegram messages; payments without a shop still alert', async () => {
  const api = fakeApi();
  const muted = new Set([5]);
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger, batchMs: 10, isMuted: async (id) => muted.has(id) });
  alerts.paid('-1005', { ...intent(1), merchant_id: 5 }, { payer_name: 'A' }); // suspended shop's group
  alerts.paid('-1006', { ...intent(2), merchant_id: 6 }, { payer_name: 'B' });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'S1', merchant_id: 5 }, intent: null, reason: 'no_order', merchantName: 'Muted' });
  await alerts.review({ transaction: { amount: '5.00', currency: 'USD', trx_id: 'U1', merchant_id: null }, intent: null, reason: 'unrouted' });
  await alerts.webhookFailed({ order_ref: '#9', merchant_id: 5 }, new Error('timeout'), 'Muted');
  await alerts.webhookFailed({ order_ref: '#10', merchant_id: 6 }, new Error('timeout'), 'Open');
  await delay(40);
  await alerts.flush();
  assert.deepEqual(api.sent.map((m) => [m.chat, m.text.split('\n')[0]]).sort(), [
    ['-100', '⚠️ เงินเข้าแต่จับคู่อัตโนมัติไม่ได้ (ต้องตรวจ)'],
    ['-100', '❗ ส่ง webhook แจ้ง order #10 ของร้าน Open ไม่สำเร็จหลายครั้ง (timeout)'],
    ['-1006', '✅ ชำระแล้ว: order #2'],
  ]);
  assert.match(api.sent.find((m) => m.text.startsWith('⚠️')).text, /Trx U1/);
});

test('unreadable messages name the bank they came from; review reasons cover the bank checks', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger });
  await alerts.unparsed({ reason: 'not_a_payment', text: 'Member sent 1/ A/B on 12-Sep-2022 at 18:40:31/FT22213H2KSC', bank: 'WOORI' });
  await alerts.unparsed({ reason: 'not_a_payment', text: 'Welcome to ABA notifications' });
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT1' }, intent: null, reason: 'bank_mismatch', merchantName: 'Shop A' });
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT2' }, intent: null, reason: 'account_mismatch', merchantName: 'Shop A' });
  assert.match(api.sent[0].text, /^❗ อ่านข้อความจาก Woori ไม่ออก \(not_a_payment\) ถูกเก็บใน aba_unparsed/);
  assert.match(api.sent[1].text, /^❗ อ่านข้อความจาก ABA ไม่ออก/);
  assert.match(api.sent[2].text, /บอทของธนาคารอื่น/);
  assert.match(api.sent[3].text, /เลขบัญชีในแจ้งเตือนไม่ตรงกับ QR/);
  await alerts.review({ transaction: { amount: '0.10', currency: 'USD', trx_id: 'FT3' }, intent: null, reason: 'receiver_unknown', merchantName: 'Shop A' });
  assert.match(api.sent[4].text, /ไม่บอกชื่อหรือเลขบัญชีผู้รับ/);
});

// ---------- money that needs review: the shop is told in its own group ----------

const fakeShops = ({ alerts = 1, chat = -1001 } = {}) => ({
  getRow: async () => ({ name: 'Shop A' }),
  accountRow: async () => ({ tg_chat_id: chat, tg_alerts: alerts }),
});
const tx = (trx) => ({ trx_id: trx, amount: '9.97', currency: 'USD', merchant_id: 3, account_id: 7, payer_name: 'SOK DARA', payer_account: '*123' });

test('a payment that needs review is told to its shop\'s group with the reason; the platform chat skips those with no order', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, platformChatId: '-100', logger });
  const route = reviewRouter({ alerts, merchants: fakeShops() });
  await route({ transaction: tx('T1'), intent: { order_ref: 'ORD-1' }, reason: 'double_payment' });
  await route({ transaction: tx('T2'), intent: null, reason: 'no_order', platform: false });
  const to = (chat) => api.sent.filter((m) => String(m.chat) === chat).map((m) => m.text);
  assert.equal(to('-100').length, 1, 'the platform chat gets only the one with an order');
  assert.match(to('-100')[0], /ร้าน: Shop A/);
  const shop = to('-1001');
  assert.equal(shop.length, 2);
  assert.match(shop[0], /^⚠️ เงินเข้า \$9\.97 ยังไม่ได้ผูกกับ order\nจาก SOK DARA \(\*123\) · Trx T1\nสาเหตุ: order ORD-1 จ่ายไปแล้ว ลูกค้าอาจโอนซ้ำ\n/);
  assert.match(shop[1], /สาเหตุ: ไม่มี order ที่ตรงกับยอดนี้/);
});

test('no notice in the group when its notices are off or the shop is suspended', async () => {
  const api = fakeApi();
  const off = reviewRouter({ alerts: new TelegramAlerts({ api, platformChatId: '', logger }), merchants: fakeShops({ alerts: 0 }) });
  await off({ transaction: tx('T3'), intent: null, reason: 'late_payment' });
  const muted = new TelegramAlerts({ api, platformChatId: '', logger, isMuted: async () => true });
  await reviewRouter({ alerts: muted, merchants: fakeShops() })({ transaction: tx('T4'), intent: null, reason: 'late_payment' });
  assert.equal(api.sent.length, 0);
});

test('a paid notice says when the money came after the QR expired', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, platformChatId: null, logger, batchMs: 10 });
  alerts.paid('-1001', { ...intent(9), matched_by: 'late' }, { payer_name: 'SOK DARA' });
  await delay(40);
  await alerts.flush();
  assert.match(api.sent[0].text, /Trx T9 · จ่ายหลัง QR หมดอายุ/);
});
