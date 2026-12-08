import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPayPage } from '../src/paypage.js';

const state = (amount, payAmount) => ({
  status: 'pending', merchant: 'BOU BIBI', order_ref: 'ORDER-1', currency: 'USD', amount, pay_amount: payAmount,
  expires_at: Date.now() + 600_000, can_renew: false, return_url: null, paid_at: null,
});

test('the payment page shows the amount to pay and the order total, with no "You save" line', () => {
  // the QR amount is a few cents under the price (unique among the pending requests of the account)
  const html = renderPayPage({ state: state('12.00', '11.99'), publicId: 'p1', nonce: 'n' });
  assert.doesNotMatch(html, /You save/i);
  assert.match(html, /<div class="amount">\$11\.99<\/div>/);
  assert.match(html, /Order total \$12\.00/);
});

test('a QR amount raised above the price is explained as a fee', () => {
  const html = renderPayPage({ state: state('12.00', '12.01'), publicId: 'p1', nonce: 'n' });
  assert.match(html, /Order total \$12\.00 incl\. \$0\.01 fee/);
});

test('the payment page works for any bank: no ABA-only instruction', () => {
  const html = renderPayPage({ state: state('12.00', '11.99'), publicId: 'p1', nonce: 'n' });
  assert.match(html, /Open any KHQR banking app \(ABA, ACLEDA, Wing, Woori…\)/);
  assert.doesNotMatch(html, /ABA Mobile/);
});

test('the payment page shows the bank the money goes to, with its logo', () => {
  const html = renderPayPage({ state: state('12.00', '11.99'), publicId: 'p1', nonce: 'n', bank: 'WOORI' });
  assert.match(html, /<p class="bank"><img class="bank-logo" src="\/banks\/woori\.png\?v=[0-9a-f]{12}" alt="" width="20" height="20">Woori<\/p>/);
  const aba = renderPayPage({ state: state('12.00', '11.99'), publicId: 'p1', nonce: 'n', bank: 'ABA' });
  assert.match(aba, /src="\/banks\/aba\.png\?v=[0-9a-f]{12}"/);
});
