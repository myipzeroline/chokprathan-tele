// Woori Bank (Cambodia) "Woori WON Alert" messages, the bank of a KHQR, and the account numbers inside it. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWooriMessage, looksLikeWoori } from '../src/parser-woori.js';
import { bankOfKhqr, bankName } from '../src/banks.js';
import { decodeKhqr, accountNumbersOf } from '../src/khqr.js';

// an alert in Woori's live (2026) format, and a QR laid out like Woori's "My QR" (test names and numbers)
const LIVE = 'USD 0.10 is paid via QR Scan by /SOK DARA/Wing Bank (Cambodia) Plc to TEST SHOP on 07-Dec-2026 at 20:26:23/FT26341AA001';
const WOORI_QR = '00020101021129390016wbkhkhppxxx@wbkh0108111122220203WBC5204599953031165802KH5909TEST SHOP6010Phnom Penh62120708111133336304E122';
// BOU BIBI's printed ABA KHQR (same literal as SHOP_QR in khqr.test.js)
const ABA_QR = '00020101021130510016abaakhppxxx@abaa01151251011071351770208ABA Bank5204581453031165802KH5908BOU BIBI'
  + '6010PHNOM PENH624268380010PAYWAY@ABA01071491980020903198550363045DC3';
const iso = (r) => ({ ...r.tx, paidAt: r.tx.paidAt?.toISOString() ?? null });

test('an alert in the live format (QR Scan from Wing)', () => {
  assert.deepEqual(iso(parseWooriMessage(LIVE, { tzOffsetMinutes: 420 })), {
    trxId: 'FT26341AA001', apv: null, amount: '0.10', currency: 'USD', payerName: 'SOK DARA', payerAccount: null,
    method: 'QR Scan · Wing Bank (Cambodia) Plc', merchant: 'TEST SHOP', receiverAccount: null, paidAt: '2026-12-07T13:26:23.000Z',
  });
});

test('guide format: QR payment into a named account', () => {
  const t = 'Received fund into account 22833545 KHR 15,000 from QR payment paid by 50620069/ Thorn Sovanekdoungchanpisey/ '
    + 'AMK Microfinance Institution Plc to MBQ2 Merchant2 on 13-Sep-2022 at 09:13:00/ FT22213Y9V24';
  assert.deepEqual(iso(parseWooriMessage(t)), {
    trxId: 'FT22213Y9V24', apv: null, amount: '15000.00', currency: 'KHR', payerName: 'Thorn Sovanekdoungchanpisey',
    payerAccount: '50620069', method: 'QR payment · AMK Microfinance Institution Plc', merchant: 'MBQ2 Merchant2',
    receiverAccount: '22833545', paidAt: '2022-09-13T02:13:00.000Z',
  });
});

test('guide format: transfer inside Woori, no receiver name', () => {
  const t = 'Received fund KHR 20,500 from WBC transfer sent by 22834304 / VEANG CHAN on 14-Sep-2022 at 10:14:35 / FT22213SSQ6Q';
  assert.deepEqual(iso(parseWooriMessage(t)), {
    trxId: 'FT22213SSQ6Q', apv: null, amount: '20500.00', currency: 'KHR', payerName: 'VEANG CHAN', payerAccount: '22834304',
    method: 'WBC transfer', merchant: null, receiverAccount: null, paidAt: '2022-09-14T03:14:35.000Z',
  });
});

test('copy noise: line breaks, double spaces, a final dot, KHR with .00', () => {
  const r = parseWooriMessage('KHR 4,000.00 is paid via QR Scan by 012345678/SOK  DARA/ABA Bank\nto TEST SHOP on 08-Dec-2026 at 09:05:01 / FT26342AB12C.');
  assert.equal(r.ok, true);
  assert.deepEqual([r.tx.amount, r.tx.currency, r.tx.payerAccount, r.tx.payerName, r.tx.method, r.tx.trxId],
    ['4000.00', 'KHR', '012345678', 'SOK DARA', 'QR Scan · ABA Bank', 'FT26342AB12C']);
});

test('money out and the bot\'s own notices are never payments', () => {
  assert.deepEqual(parseWooriMessage('Payment USD 8.00 from account 22833537 to Bakong I / Woori Bank (Cambodia) Plc. on 13-Sep-2022 at 01:28:59 / FT22213YKQSC'),
    { ok: false, reason: 'outgoing', ignore: true });
  assert.deepEqual(parseWooriMessage('Hello! This is Woori WON Bot by Woori Bank. Below is your Telegram Group ID. Please tap to copy it '
    + 'and switch back to Woori WON Mobile to complete the setup process! Your Telegram Group ID: -608609781'), { ok: false, reason: 'notice', ignore: true });
  assert.deepEqual(parseWooriMessage('Member sent 22833537/ Merchant Testing/TrueMoney Cambodia on 12-Sep-2022 at 18:40:31/FT22213H2KSC'),
    { ok: false, reason: 'not_a_payment' });
  assert.deepEqual(parseWooriMessage(LIVE.replace('0.10', '0.105')), { ok: false, reason: 'bad_amount' });
  assert.equal(parseWooriMessage('$1.00 paid by A B (*001) on Nov 30, 05:02 PM via ABA PAY at SHOP. Trx. ID: 1, APV: 1.').ok, false);
});

test('a QR transfer out of the account (2026 wording) is money out, never a payment to review', () => {
  const out = (amount, cur, to) => `QR Fund Transfer ${cur} ${amount} from account 11113333 to ${to} on 08-Dec-2026 at 14:22:10 / FT26342AB34D`;
  assert.deepEqual(parseWooriMessage(out('5.00', 'USD', 'SOK DARA / ABA Bank')), { ok: false, reason: 'outgoing', ignore: true });
  assert.deepEqual(parseWooriMessage(out('20,000', 'KHR', 'TEST PAYEE / Wing Bank (Cambodia) Plc')), { ok: false, reason: 'outgoing', ignore: true });
  // the words anywhere but at the start, or without the account it left from, stay for review
  assert.deepEqual(parseWooriMessage(`Note: ${out('5.00', 'USD', 'X')}`), { ok: false, reason: 'not_a_payment' });
  assert.deepEqual(parseWooriMessage('QR Fund Transfer USD 5.00 to SOK DARA on 08-Dec-2026 at 14:22:10 / FT26342AB34D'), { ok: false, reason: 'not_a_payment' });
});

test('an impossible date keeps the payment without a time', () => {
  const r = parseWooriMessage(LIVE.replace('07-Dec-2026', '31-Feb-2026'));
  assert.equal(r.ok, true);
  assert.equal(r.tx.paidAt, null);
});

test('looksLikeWoori, banks, account numbers in a QR', () => {
  assert.equal(looksLikeWoori(LIVE), true);
  assert.equal(looksLikeWoori('Received fund KHR 1 from x sent by 1 / A on 01-Jan-2026 at 00:00:00 / FT12345678'), true);
  assert.equal(looksLikeWoori('hello /pair ABCD-2345'), false);
  assert.equal(bankOfKhqr(decodeKhqr(WOORI_QR)), 'WOORI');
  assert.equal(bankOfKhqr(decodeKhqr(ABA_QR)), 'ABA');
  assert.equal(bankOfKhqr({ accountId: 'shop@acld' }), null);
  assert.equal(bankName('WOORI'), 'Woori');
  assert.deepEqual(accountNumbersOf(WOORI_QR), ['11112222', '11113333']);
});
