// Change log: hash chain, append-only behaviour, request context, filters, failure handling.
// Against the MariaDB in .env, throw-away tables.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';

const { startPlatform } = await import('./helpers/platform.js');
const { config } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { AuditLog, diffChanges } = await import('../src/audit.js');
const { requestContext } = await import('../src/request-context.js');

const logger = pino({ level: 'silent' });
let P;
let dbOk = true;

before(async () => {
  try {
    P = await startPlatform(`zzau_${process.pid}_`);
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
  }
});

after(async () => {
  if (dbOk) await P.close();
});

test('records form an unbroken chain', async (t) => {
  if (!dbOk) return t.skip();
  for (let i = 0; i < 5; i++) {
    const r = await P.audit.record({ action: 'test.chain', target: `row-${i}` });
    assert.match(r.hash, /^[0-9a-f]{64}$/);
  }
  const v = await P.audit.verify();
  assert.deepEqual({ ok: v.ok, brokenAt: v.brokenAt, reason: v.reason }, { ok: true, brokenAt: null, reason: null });
  assert.ok(v.checked >= 5);
});

test('two pools writing at once never fork the chain', async (t) => {
  if (!dbOk) return t.skip();
  const pool2 = createPool({ ...config.db, poolSize: 4 });
  try {
    const other = new AuditLog({ pool: pool2, tables: P.tables, logger, tzOffsetMinutes: config.db.tzOffsetMinutes });
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? other : P.audit).record({ action: 'test.concurrent', target: String(i) })));
  } finally {
    await pool2.end();
  }
  assert.equal((await P.audit.verify()).ok, true);
  const [c] = await P.pool.query(`SELECT COUNT(*) AS n, COUNT(DISTINCT prev_hash) AS d FROM ${P.tables.audit}`);
  assert.equal(Number(c.d), Number(c.n));
});

test('Thai, emoji and over-long values are stored exactly as hashed', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({ action: 'test.long', target: 'ร้าน😀'.repeat(100), reason: 'x'.repeat(600) });
  assert.equal((await P.audit.verify()).ok, true);
  const [row] = await P.pool.query(
    `SELECT CHAR_LENGTH(target) AS t, CHAR_LENGTH(reason) AS r FROM ${P.tables.audit} WHERE action = 'test.long'`,
  );
  assert.equal(Number(row.t), 190);
  assert.equal(Number(row.r), 500);
});

test('request context fills ip, device, request id and actor', async (t) => {
  if (!dbOk) return t.skip();
  const store = {
    requestId: 'r1', ip: '1.2.3.4', userAgent: 'UA', actor: { type: 'user', id: 7, label: 'a@b.c' }, merchantId: 3,
  };
  await requestContext.run(store, () => P.audit.record({ action: 'test.ctx' }));
  const [row] = await P.audit.list({ action: 'test.ctx' });
  assert.equal(row.ip, '1.2.3.4');
  assert.equal(row.user_agent, 'UA');
  assert.equal(row.request_id, 'r1');
  assert.equal(row.actor, 'a@b.c');
  assert.equal(row.actor_type, 'user');
  assert.equal(row.actor_id, 7);
  assert.equal(row.merchant_id, 3);
});

test('filters and paging', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({ action: 'other.newest', target: 'zzz' });
  const tests = await P.audit.list({ action: 'test.', limit: 500 });
  assert.ok(tests.length >= 5);
  assert.ok(tests.every((r) => r.action.startsWith('test.')));
  assert.equal((await P.audit.list({ action: 'other.newest' })).length, 1);
  assert.equal((await P.audit.list({ q: '1.2.3.4' }))[0].action, 'test.ctx');
  const [newest] = await P.audit.list({ limit: 1 });
  const [older] = await P.audit.list({ limit: 1, beforeId: newest.id });
  assert.ok(older.id < newest.id);
});

test('platform actor is anonymised for shop views', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({ actor: { type: 'user', id: 99, label: 'root@x' }, merchantId: 5, ip: '9.9.9.9', action: 'test.root' });
  const [row] = await P.audit.list({ merchantId: 5, platformActorIds: [99] });
  assert.equal(row.action, 'test.root');
  assert.equal(row.actor, 'ผู้ดูแลแพลตฟอร์ม');
  assert.equal(row.ip, null);
  assert.equal(row.user_agent, null);
  assert.equal(row.request_id, null);
});

test('diffChanges masks secrets and skips unchanged fields', () => {
  assert.deepEqual(
    diffChanges({ name: 'x', password_hash: 'a', role: 'viewer' }, { name: 'y', password_hash: 'b', role: 'viewer' }, ['name', 'password_hash', 'role']),
    { name: ['x', 'y'], password_hash: '(เปลี่ยนแล้ว)' },
  );
  assert.equal(diffChanges({ name: 'x' }, { name: 'x' }, ['name']), null);
});

test('a failing database never throws', async () => {
  let calls = 0;
  const failures = [];
  const broken = {
    getConnection: async () => {
      calls++;
      throw new Error('database down');
    },
    query: async () => {
      throw new Error('database down');
    },
  };
  const audit = new AuditLog({ pool: broken, tables: { audit: 'x', auditHead: 'y' }, logger, tzOffsetMinutes: 420, onFailure: (f) => failures.push(f) });
  assert.equal(await audit.record({ action: 'test.fail' }), null);
  assert.equal(calls, 3);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].action, 'test.fail');
});

test('verify reports edits and unhashed rows', async (t) => {
  if (!dbOk) return t.skip();
  const Q = await startPlatform(`zzav_${process.pid}_`);
  try {
    const ids = [];
    for (const target of ['one', 'two', 'three']) ids.push((await Q.audit.record({ action: 'test.tamper', target })).id);
    assert.equal((await Q.audit.verify()).ok, true);
    await Q.pool.query(`DROP TRIGGER ${Q.tables.audit}_no_update`);
    await Q.pool.query(`UPDATE ${Q.tables.audit} SET target = 'edited' WHERE id = ?`, [ids[1]]);
    const v = await Q.audit.verify();
    assert.deepEqual({ ok: v.ok, brokenAt: v.brokenAt, reason: v.reason }, { ok: false, brokenAt: ids[1], reason: 'hash_mismatch' });
    const raw = await Q.pool.query(`INSERT INTO ${Q.tables.audit} (actor_type, action) VALUES ('system', 'test.unhashed')`);
    const after3 = await Q.audit.verify({ fromId: ids[2] });
    assert.deepEqual({ ok: after3.ok, brokenAt: after3.brokenAt, reason: after3.reason }, { ok: false, brokenAt: raw.insertId, reason: 'missing_hash' });
    // checking goes on after a break: rows written later are still verified, and every break is listed
    await Q.audit.record({ action: 'test.after_breaks' });
    const all = await Q.audit.verify();
    assert.equal(all.breakCount, 2, JSON.stringify(all));
    assert.deepEqual(all.breaks.map((b) => b.id), [ids[1], raw.insertId]);
    assert.equal(all.checked, 5, 'the 3 original rows, the unhashed row and the later row were all walked');
  } finally {
    await Q.close();
  }
});

// ---------- fixes from the final review ----------

test('lone surrogates are stored and hashed the same', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({
    action: 'test.surrogate', target: 'x\ud800y', reason: 'wrong \ud83d',
    actor: { type: 'user', id: 5, label: 'me\udc00@x.co' }, details: 'raw \ud800 text',
  });
  const v = await P.audit.verify();
  assert.equal(v.ok, true, JSON.stringify(v));
});

test('the login filter includes failed and locked sign-ins', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({ action: 'login' });
  await P.audit.record({ action: 'login.failed' });
  const rows = await P.audit.list({ action: 'login.', limit: 500 });
  assert.ok(rows.some((r) => r.action === 'login'), 'plain login');
  assert.ok(rows.some((r) => r.action === 'login.failed'), 'failed login');
});

test('text search also finds Trx ids kept in details and changes', async (t) => {
  if (!dbOk) return t.skip();
  await P.audit.record({ action: 'payment.unlink', target: 'ORDER-9', details: { trx_id: 'TRX424242' }, changes: { trx_id: ['TRX515151', null] } });
  assert.ok((await P.audit.list({ q: 'TRX424242' })).some((r) => r.action === 'payment.unlink'), 'details');
  assert.ok((await P.audit.list({ q: 'TRX515151' })).some((r) => r.action === 'payment.unlink'), 'changes');
});
