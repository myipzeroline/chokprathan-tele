import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pino from 'pino';
import { TelegramAlerts } from '../src/alerts.js';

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
