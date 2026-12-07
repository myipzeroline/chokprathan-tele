// Exchange rates to baht for the Telegram fee report: parsed from the free source (base USD), kept for an hour,
// null (and logged) when the source fails or answers nonsense, nothing fetched when switched off. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { FxRates } = await import('../src/fx.js');

const quiet = () => {
  const warned = [];
  return { warned, child: () => ({ warn: (o, msg) => warned.push(msg), info() {} }) };
};
const answer = (body, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });
const SAMPLE = { result: 'success', base_code: 'USD', rates: { USD: 1, THB: 34, KHR: 4000 } };

test('baht per USD and per KHR from a USD-based answer', async () => {
  const fx = new FxRates({ url: 'https://rates.test/USD', fetchImpl: answer(SAMPLE), logger: quiet() });
  assert.deepEqual(await fx.toThb(), { USD: 34, KHR: 34 / 4000 });
});

test('rates are kept for an hour, then fetched again', async () => {
  let calls = 0;
  let now = 0;
  const fx = new FxRates({ url: 'https://rates.test/USD', fetchImpl: async (...a) => { calls++; return answer(SAMPLE)(...a); }, logger: quiet(), now: () => now });
  await fx.toThb();
  now = 3_599_000;
  await fx.toThb();
  assert.equal(calls, 1);
  now = 3_601_000;
  await fx.toThb();
  assert.equal(calls, 2);
});

test('a failing or odd source gives null and a log line; no KHR in the answer gives KHR null', async () => {
  for (const fetchImpl of [answer({}, 500), answer({ base_code: 'EUR', rates: { THB: 38 } }), answer({ base_code: 'USD', rates: { THB: 'x' } }),
    async () => { throw new Error('getaddrinfo ENOTFOUND'); }]) {
    const logger = quiet();
    assert.equal(await new FxRates({ url: 'https://rates.test/USD', fetchImpl, logger }).toThb(), null);
    assert.equal(logger.warned.length, 1);
  }
  const noKhr = new FxRates({ url: 'https://rates.test/USD', fetchImpl: answer({ base_code: 'USD', rates: { THB: 34 } }), logger: quiet() });
  assert.deepEqual(await noKhr.toThb(), { USD: 34, KHR: null });
});

test('no address: switched off, nothing fetched', async () => {
  let calls = 0;
  const fx = new FxRates({ url: '', fetchImpl: async () => { calls++; return answer(SAMPLE)(); }, logger: quiet() });
  assert.equal(await fx.toThb(), null);
  assert.equal(calls, 0);
});
