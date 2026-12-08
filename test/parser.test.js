import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAbaMessage, looksLikeAba, normalizeAmount } from '../src/parser.js';

const ICT = 420; // +07:00
const at = (iso) => new Date(iso);

test('parses the ABA PAY notification from the screenshot', () => {
  const text = '$1.00 paid by SOK DARA (*123) on Nov 30, 05:02 PM via ABA PAY at BOU BIBI. '
    + 'Trx. ID: 100000000000101, APV: 111111.';
  const r = parseAbaMessage(text, { receivedAt: at('2026-11-30T17:02:54+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.ok, true);
  assert.deepEqual({ ...r.tx, paidAt: r.tx.paidAt.toISOString() }, {
    trxId: '100000000000101',
    apv: '111111',
    amount: '1.00',
    currency: 'USD',
    payerName: 'SOK DARA',
    payerAccount: '*123',
    method: 'ABA PAY',
    merchant: 'BOU BIBI',
    paidAt: '2026-11-30T10:02:00.000Z',
  });
});

test('second screenshot message gets its own trx id and time', () => {
  const text = '$1.00 paid by SOK DARA (*123) on Nov 30, 04:50 PM via ABA PAY at BOU BIBI. '
    + 'Trx. ID: 100000000000102, APV: 222222.';
  const r = parseAbaMessage(text, { receivedAt: at('2026-11-30T16:50:51+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.tx.trxId, '100000000000102');
  assert.equal(r.tx.apv, '222222');
  assert.equal(r.tx.paidAt.toISOString(), '2026-11-30T09:50:00.000Z');
});

test('multi-line Telegram style, riel amount with thousands separator, leading emoji', () => {
  const text = '💰 ៛40,000 paid by SOK DARA (*123) on Jan 05, 09:15 AM via ABA KHQR at MY SHOP.\n'
    + 'Trx. ID: 123456789012345\nAPV: 654321';
  const r = parseAbaMessage(text, { receivedAt: at('2027-01-05T09:15:30+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.ok, true);
  assert.equal(r.tx.amount, '40000.00');
  assert.equal(r.tx.currency, 'KHR');
  assert.equal(r.tx.payerName, 'SOK DARA');
  assert.equal(r.tx.method, 'ABA KHQR');
  assert.equal(r.tx.merchant, 'MY SHOP');
  assert.equal(r.tx.trxId, '123456789012345');
  assert.equal(r.tx.apv, '654321');
  assert.equal(r.tx.paidAt.toISOString(), '2027-01-05T02:15:00.000Z');
});

test('payer without account suffix, other-bank KHQR method with dots', () => {
  const text = '$2.50 paid by JOHN SMITH on Nov 30, 11:59 PM via KHQR (ACLEDA Bank Plc.) at BOU BIBI. '
    + 'Trx. ID: 111222333, APV: 999888.';
  const r = parseAbaMessage(text, { receivedAt: at('2026-11-30T23:59:40+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.tx.payerName, 'JOHN SMITH');
  assert.equal(r.tx.payerAccount, null);
  assert.equal(r.tx.method, 'KHQR (ACLEDA Bank Plc.)');
  assert.equal(r.tx.merchant, 'BOU BIBI');
});

test('message about Dec 31 received on Jan 1 belongs to the previous year', () => {
  const text = '$5.00 paid by A B (*001) on Dec 31, 11:59 PM via ABA PAY at SHOP. Trx. ID: 42, APV: 1.';
  const r = parseAbaMessage(text, { receivedAt: at('2027-01-01T00:00:20+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.tx.paidAt.toISOString(), '2026-12-31T16:59:00.000Z');
});

test('12 AM / 12 PM conversion', () => {
  const mk = (t) => `$1.00 paid by A (*1) on Nov 30, ${t} via ABA PAY at S. Trx. ID: 9, APV: 9.`;
  const recv = at('2026-11-30T23:00:00+07:00');
  assert.equal(parseAbaMessage(mk('12:05 AM'), { receivedAt: recv, tzOffsetMinutes: ICT }).tx.paidAt.toISOString(),
    '2026-11-29T17:05:00.000Z');
  assert.equal(parseAbaMessage(mk('12:05 PM'), { receivedAt: recv, tzOffsetMinutes: ICT }).tx.paidAt.toISOString(),
    '2026-11-30T05:05:00.000Z');
});

test('amount/currency variants', () => {
  const tail = ' paid by A (*1) on Nov 30, 01:00 PM via ABA PAY at S. Trx. ID: 7, APV: 7.';
  const p = (head) => parseAbaMessage(head + tail, { receivedAt: at('2026-11-30T14:00:00+07:00'), tzOffsetMinutes: ICT }).tx;
  assert.deepEqual([p('$1,234.5').amount, p('$1,234.5').currency], ['1234.50', 'USD']);
  assert.deepEqual([p('USD 3').amount, p('USD 3').currency], ['3.00', 'USD']);
  assert.deepEqual([p('5,000 KHR').amount, p('5,000 KHR').currency], ['5000.00', 'KHR']);
  assert.deepEqual([p('៛ 100').amount, p('៛ 100').currency], ['100.00', 'KHR']);
});

test('merchant names containing commas and dots', () => {
  const text = '$1.00 paid by A (*1) on Nov 30, 01:00 PM via ABA PAY at ABC CO., LTD. Trx. ID: 77, APV: 88.';
  const r = parseAbaMessage(text, { receivedAt: at('2026-11-30T14:00:00+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.tx.merchant, 'ABC CO., LTD');
});

test('impossible calendar date keeps the transaction but leaves paidAt null', () => {
  const text = '$1.00 paid by A (*1) on Feb 30, 01:00 PM via ABA PAY at S. Trx. ID: 5, APV: 5.';
  const r = parseAbaMessage(text, { receivedAt: at('2027-03-01T10:00:00+07:00'), tzOffsetMinutes: ICT });
  assert.equal(r.ok, true);
  assert.equal(r.tx.paidAt, null);
});

test('rejects non-payment messages and payments without a Trx. ID', () => {
  assert.deepEqual(parseAbaMessage('Your OTP is 123456').ok, false);
  const r = parseAbaMessage('$1.00 paid by A (*1) on Nov 30, 01:00 PM via ABA PAY at S.');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_trx_id');
  assert.equal(parseAbaMessage('$1.00 refunded to A. Trx. ID: 5').reason, 'not_a_payment');
});

test('looksLikeAba / normalizeAmount helpers', () => {
  assert.equal(looksLikeAba('$1.00 paid by X ... Trx. ID: 1'), true);
  assert.equal(looksLikeAba('hello'), false);
  assert.equal(normalizeAmount('0001.5'), '1.50');
  assert.equal(normalizeAmount('1.999'), null);
  assert.equal(normalizeAmount('1.230'), '1.23');
  assert.equal(normalizeAmount('abc'), null);
});

test('ABA\'s "linked to this Telegram group" notice is not a payment and is dropped quietly', () => {
  const text = '🎉 Congratulations! You\'ve successfully linked TEST SHOP to this Telegram group. All ABA Pay payment notifications will appear here. Thank you for choosing ABA Bank!';
  assert.deepEqual(parseAbaMessage(text), { ok: false, reason: 'notice', ignore: true });
});
