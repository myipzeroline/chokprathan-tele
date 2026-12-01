import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidateAmounts, formatMoney } from '../src/money.js';

test('unique amounts: down / up / both, skipping round prices', () => {
  assert.deepEqual(candidateAmounts('1.20', 'USD', { slots: 6, direction: 'down' }), ['1.19', '1.18', '1.17', '1.16', '1.14', '1.13']);
  assert.deepEqual(candidateAmounts('1.20', 'USD', { slots: 4, direction: 'up' }), ['1.21', '1.22', '1.23', '1.24']);
  assert.deepEqual(candidateAmounts('1.20', 'USD', { slots: 6, direction: 'both' }), ['1.19', '1.21', '1.18', '1.22', '1.17', '1.23']);
  assert.deepEqual(candidateAmounts('4000.00', 'KHR', { slots: 3, direction: 'down' }), ['3900.00', '3800.00', '3700.00']);
  assert.deepEqual(candidateAmounts('0.03', 'USD', { slots: 5, direction: 'down' }), ['0.02', '0.01']);
  assert.equal(candidateAmounts('0.03', 'USD', { slots: 4, direction: 'both' }).length, 4);
});

test('money formatting', () => {
  assert.equal(formatMoney('1234.5', 'USD'), '$1,234.50');
  assert.equal(formatMoney('40000.00', 'KHR'), '៛40,000');
});
