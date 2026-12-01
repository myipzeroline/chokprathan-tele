import crypto from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashPassword, verifyPassword, passwordProblem, temporaryPassword, createVault, base32Encode, base32Decode,
  totpAt, verifyTotp, apiSignature, ipAllowed, safeEqual,
} from '../src/security.js';

test('scrypt password hashes verify and are salted', async () => {
  const a = await hashPassword('correct horse 42');
  const b = await hashPassword('correct horse 42');
  assert.notEqual(a, b);
  assert.equal(await verifyPassword('correct horse 42', a), true);
  assert.equal(await verifyPassword('correct horse 43', a), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('password policy and temporary passwords', () => {
  assert.match(passwordProblem('short1'), /10/);
  assert.match(passwordProblem('onlyletterslong'), /ตัวเลข/);
  assert.equal(passwordProblem('letters and 123'), null);
  const tmp = temporaryPassword();
  assert.equal(passwordProblem(tmp), null);
});

test('vault: AES-GCM round trip, tamper detection, key check', () => {
  const vault = createVault(Buffer.alloc(32, 7).toString('base64'));
  const blob = vault.encrypt('whsec_secret');
  assert.equal(vault.decrypt(blob), 'whsec_secret');
  const parts = blob.split('.');
  parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith('A') ? 'BB' : 'AA');
  assert.throws(() => vault.decrypt(parts.join('.')));
  assert.throws(() => createVault('short'), /MASTER_KEY/);
});

test('TOTP matches RFC 6238 vectors and refuses reuse', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode(secret).toString(), '12345678901234567890');
  assert.equal(totpAt(secret, Math.floor(59 / 30), 8), '94287082');
  assert.equal(totpAt(secret, Math.floor(1111111109 / 30), 8), '07081804');
  const now = 1_796_000_000_000;
  const code = totpAt(secret, Math.floor(now / 30_000));
  const step = verifyTotp(secret, code, { now });
  assert.equal(step, Math.floor(now / 30_000));
  assert.equal(verifyTotp(secret, code, { now, lastStep: step }), null, 'a used code is refused');
  assert.equal(verifyTotp(secret, '000000', { now: now + 10 * 60_000 }), null);
});

test('API signature covers method, path, timestamp, nonce and body', () => {
  const p = { timestamp: 1796000000, nonce: 'n0nce-0123456789ab', method: 'post', path: '/v1/payments', body: '{"amount":"1.20"}' };
  const sig = apiSignature('s3cret', p);
  assert.match(sig, /^v1=[0-9a-f]{64}$/);
  assert.equal(sig, apiSignature('s3cret', { ...p, method: 'POST' }));
  // the documented base string, so other languages can check their implementation against it
  const base = `v1:1796000000:n0nce-0123456789ab:POST:/v1/payments:${crypto.createHash('sha256').update(p.body).digest('hex')}`;
  assert.equal(sig, `v1=${crypto.createHmac('sha256', 's3cret').update(base).digest('hex')}`);
  for (const change of [{ timestamp: 1796000001 }, { nonce: 'n0nce-0123456789ac' }, { path: '/v1/payments?x=1' }, { body: '{"amount":"9.99"}' }]) {
    assert.notEqual(apiSignature('s3cret', { ...p, ...change }), sig);
  }
  assert.equal(safeEqual(sig, apiSignature('s3cret', p)), true);
});

test('IP allowlist with single addresses and IPv4 CIDR', () => {
  assert.equal(ipAllowed('1.2.3.4', []), true);
  assert.equal(ipAllowed('1.2.3.4', ['1.2.3.4']), true);
  assert.equal(ipAllowed('::ffff:1.2.3.4', ['1.2.3.0/24']), true);
  assert.equal(ipAllowed('1.2.4.4', ['1.2.3.0/24']), false);
  assert.equal(ipAllowed('10.0.0.1', ['0.0.0.0/0']), true);
});
