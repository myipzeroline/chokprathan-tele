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
      sent.push(params.text);
      return true;
    },
  };
}

test('paid alerts close together become one summary message', async () => {
  const api = fakeApi();
  const alerts = new TelegramAlerts({ api, chatId: '-100', logger: pino({ level: 'silent' }), batchMs: 50 });
  alerts.paid(intent(1), { payer_name: 'A' });
  alerts.paid(intent(2, '1.18'), { payer_name: 'B' });
  alerts.paid(intent(3, '1.17'), { payer_name: 'C' });
  await delay(120);
  await alerts.flush();
  assert.equal(api.sent.length, 1);
  assert.match(api.sent[0], /ชำระแล้ว 3 order \(รวม \$3\.54\)/);
  assert.match(api.sent[0], /#2 \$1\.18 B/);
});

test('a single paid alert keeps the detailed format; 429 is retried, not dropped', async () => {
  const api = fakeApi({ rateLimitFirst: 2 });
  const alerts = new TelegramAlerts({ api, chatId: '-100', logger: pino({ level: 'silent' }), batchMs: 10 });
  alerts.paid(intent(7), { payer_name: 'SOK DARA', payer_account: '*123' });
  await delay(40);
  await alerts.flush();
  assert.equal(api.sent.length, 1);
  assert.match(api.sent[0], /order #7\n\$1\.19 \(ราคา \$1\.20\)\nจาก SOK DARA \(\*123\)\nTrx T7/);
});
