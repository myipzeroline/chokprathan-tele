// Bank logos: public PNGs at /banks/<file> (payment page, console, shops' own websites), versioned links cached for
// good, never written to the request log. Pure (no database).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Fastify from 'fastify';
import { registerBankLogos, bankLogoPath } from '../src/bank-logos.js';
import { isExcludedPath } from '../src/request-log.js';

const app = Fastify();
registerBankLogos(app);
await app.ready();

test('each bank has a versioned logo link; an unknown bank has none', () => {
  assert.match(bankLogoPath('ABA'), /^\/banks\/aba\.png\?v=[0-9a-f]{12}$/);
  assert.match(bankLogoPath('WOORI'), /^\/banks\/woori\.png\?v=[0-9a-f]{12}$/);
  assert.equal(bankLogoPath('ACLEDA'), null);
});

test('logos are public PNGs any website may show; a versioned link is cached for good', async () => {
  const res = await app.inject({ method: 'GET', url: bankLogoPath('WOORI') });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.deepEqual(res.rawPayload, fs.readFileSync(new URL('../src/logos/woori.png', import.meta.url)));
  assert.equal(res.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.match(res.headers['cache-control'], /immutable/);
  const plain = await app.inject({ method: 'GET', url: '/banks/aba.png' });
  assert.equal(plain.statusCode, 200);
  assert.doesNotMatch(plain.headers['cache-control'], /immutable/);
});

test('only the logo files are served', async () => {
  for (const url of ['/banks/acleda.png', '/banks/..%2Fbanks.js', '/banks/aba.svg', '/banks/']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
  }
});

test('logo requests stay out of the request log', () => {
  assert.equal(isExcludedPath('/banks/woori.png?v=abc'), true);
  assert.equal(isExcludedPath('/pay/abc'), false);
});
