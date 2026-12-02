// Pure pieces of the tamper-evident log: canonical row text, chained hash, character-safe truncation,
// and the per-request context store. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENESIS_HASH, HASHED_FIELDS, canonicalAuditRow, auditRowHash, truncateChars,
} from '../src/audit-chain.js';
import { requestContext, currentRequest, annotateRequest, newRequestId } from '../src/request-context.js';

const base = {
  at: '2026-12-01 09:30:00.123',
  actor_type: 'user',
  actor_id: 7,
  actor_label: 'owner@shop.test',
  merchant_id: 3,
  action: 'merchant.update',
  target: 'M7K2Q9XD',
  ip: '203.0.113.9',
  user_agent: 'Mozilla/5.0',
  request_id: 'abcdefghijklmnop',
  reason: 'typo in name',
  changes: '{"name":["Old","New"]}',
  details: '{"source":"console"}',
};

test('truncation counts characters, not UTF-16 units', () => {
  assert.equal(truncateChars('😀😀😀', 2), '😀😀');
  assert.equal(truncateChars('ร้านค้า', 3), 'ร้า');
  assert.equal(truncateChars(null, 5), null);
});

test('hash changes when any hashed field changes', () => {
  const original = auditRowHash(GENESIS_HASH, base);
  assert.match(original, /^[0-9a-f]{64}$/);
  for (const field of HASHED_FIELDS) {
    const changed = { ...base, [field]: typeof base[field] === 'number' ? base[field] + 1 : `${base[field]}x` };
    assert.notEqual(auditRowHash(GENESIS_HASH, changed), original, `changing ${field} must change the hash`);
  }
  assert.notEqual(auditRowHash('f'.repeat(64), base), original, 'changing the previous hash must change the hash');
});

test('hash is stable for Thai, emoji and long text', () => {
  const row = { ...base, target: 'ร้าน😀'.repeat(50) };
  assert.equal(auditRowHash(GENESIS_HASH, row), auditRowHash(GENESIS_HASH, row));
  assert.equal(canonicalAuditRow({ ...row, actor_id: 7n }), canonicalAuditRow({ ...row, actor_id: 7 }));
  assert.equal(canonicalAuditRow({ ...row, ip: undefined }), canonicalAuditRow({ ...row, ip: null }));
});

test('annotateRequest merges inside a request and is a no-op outside', () => {
  const store = { requestId: 'r1', summary: null, actor: null };
  requestContext.run(store, () => {
    annotateRequest({ summary: 'x' });
    assert.equal(currentRequest().summary, 'x');
    assert.equal(currentRequest().requestId, 'r1');
  });
  assert.equal(currentRequest(), null);
  assert.doesNotThrow(() => annotateRequest({}));
});

test('request ids are 16 url-safe chars and unique', () => {
  const ids = Array.from({ length: 1000 }, newRequestId);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(new Set(ids).size, 1000);
});
