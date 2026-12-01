import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc16, parseTlv, decodeKhqr, buildDynamicKhqr, formatKhqrAmount, validateTemplate } from '../src/khqr.js';

// The shop's printed KHQR (BOU BIBI, Merchant ID 125101107135177), decoded from the QR image.
const SHOP_QR = '00020101021130510016abaakhppxxx@abaa01151251011071351770208ABA Bank5204581453031165802KH5908BOU BIBI'
  + '6010PHNOM PENH624268380010PAYWAY@ABA01071491980020903198550363045DC3';

test('CRC-16 matches the CRC printed in the real shop QR', () => {
  assert.equal(crc16(SHOP_QR.slice(0, -4)), '5DC3');
});

test('decodes the shop QR', () => {
  const info = decodeKhqr(SHOP_QR);
  assert.equal(info.crcValid, true);
  assert.equal(info.dynamic, false);
  assert.equal(info.accountId, 'abaakhppxxx@abaa');
  assert.equal(info.merchantId, '125101107135177');
  assert.equal(info.acquirer, 'ABA Bank');
  assert.equal(info.merchantName, 'BOU BIBI');
  assert.equal(info.currency, 'KHR');
  assert.equal(info.amount, null);
});

test('dynamic QR: amount locked, everything else about the merchant unchanged', () => {
  const createdAt = 1796087000000;
  const expiresAt = createdAt + 600_000;
  const { qr, md5 } = buildDynamicKhqr(SHOP_QR, { amount: '1.17', currency: 'USD', createdAt, expiresAt });
  const info = decodeKhqr(qr);
  assert.equal(info.crcValid, true);
  assert.equal(info.dynamic, true);
  assert.equal(info.currency, 'USD');
  assert.equal(info.amount, '1.17');
  assert.match(md5, /^[0-9a-f]{32}$/);

  const before = Object.fromEntries(parseTlv(SHOP_QR).map((f) => [f.tag, f.value]));
  const after = Object.fromEntries(info.fields.map((f) => [f.tag, f.value]));
  for (const tag of ['00', '30', '52', '58', '59', '60', '62']) assert.equal(after[tag], before[tag], `tag ${tag} changed`);
  assert.deepEqual(info.fields.map((f) => f.tag), ['00', '01', '30', '52', '53', '54', '58', '59', '60', '62', '99', '63']);
  assert.equal(after['99'], `0013${createdAt}0113${expiresAt}`);
});

test('re-templating a dynamic QR replaces (not duplicates) amount and timestamps', () => {
  const t = 1796087000000;
  const first = buildDynamicKhqr(SHOP_QR, { amount: '1.17', currency: 'USD', createdAt: t, expiresAt: t + 1000 }).qr;
  const second = decodeKhqr(buildDynamicKhqr(first, { amount: '4000.00', currency: 'KHR', createdAt: t, expiresAt: t + 2000 }).qr);
  assert.equal(second.fields.filter((f) => f.tag === '54').length, 1);
  assert.equal(second.fields.filter((f) => f.tag === '99').length, 1);
  assert.equal(second.amount, '4000');
  assert.equal(second.currency, 'KHR');
});

test('amount formatting follows the Bakong SDK rules', () => {
  assert.equal(formatKhqrAmount('1.17', 'USD'), '1.17');
  assert.equal(formatKhqrAmount('5.00', 'USD'), '5');
  assert.equal(formatKhqrAmount('4000.00', 'KHR'), '4000');
  assert.throws(() => formatKhqrAmount('4000.50', 'KHR'), /whole riel/);
});

test('bad templates and timestamps are rejected', () => {
  assert.throws(() => validateTemplate(SHOP_QR.slice(0, -1) + '0'), /CRC/);
  assert.throws(() => decodeKhqr('0002'), /truncated|invalid/);
  assert.throws(() => buildDynamicKhqr(SHOP_QR, { amount: '1.00', currency: 'USD', createdAt: 1796087000000, expiresAt: 1796087000000 }), /expiry/);
  assert.throws(() => buildDynamicKhqr(SHOP_QR, { amount: '1.00', currency: 'EUR', createdAt: 1796087000000, expiresAt: 1796087600000 }), /currency/);
});
