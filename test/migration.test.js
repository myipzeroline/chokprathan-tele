// Upgrade path from the single-shop schema + fresh installs, against the MariaDB in .env (throw-away tables).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_TABLE_PREFIX = `zzmg_${process.pid}_`;
const { config, tableNames } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { migrate, migrationErrorKind } = await import('../src/schema.js');
const legacy = await import('./fixtures/legacy-schema.js');

const SHOP_QR_USD = '00020101021130510016abaakhppxxx@abaa01151251011071351770208ABA Bank5204581453038405802KH5908BOU BIBI'
  + '6010PHNOM PENH624268380010PAYWAY@ABA010714919800209031985503630428FB';
const up = tableNames();
const fresh = tableNames(`zzmf_${process.pid}_`);
const pool = createPool({ ...config.db, poolSize: 3 });
let dbOk = true;
const indexes = async (table) => (await pool.query(`SHOW INDEX FROM ${table}`)).map((r) => r.Key_name);

before(async () => {
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    dbOk = false;
    console.warn(`MariaDB not reachable, skipping: ${err.message}`);
  }
});

after(async () => {
  if (dbOk) {
    for (const t of [up, fresh]) await pool.query(`DROP TABLE IF EXISTS ${Object.values(t).join(', ')}`);
  }
  await pool.end();
});

test('fresh install creates every table and is idempotent', async (t) => {
  if (!dbOk) return t.skip();
  assert.equal(await migrate(pool, fresh, { bootstrap: { khqrTemplate: '' } }), null);
  await migrate(pool, fresh, { bootstrap: { khqrTemplate: '' } });
  for (const table of Object.values(fresh)) {
    assert.equal((await pool.query('SHOW TABLES LIKE ?', [table])).length, 1, `${table} exists`);
  }
  assert.ok((await indexes(fresh.users)).includes('uq_superadmin'));
});

test('single-shop install is upgraded and its data attached to merchant #1', async (t) => {
  if (!dbOk) return t.skip();
  await legacy.migrate(pool, { tx: up.tx, unparsed: up.unparsed, intents: up.intents });
  await pool.query(
    `INSERT INTO ${up.tx} (trx_id, amount, currency, received_at, source, raw_text, claimed_at, claimed_ref)
     VALUES ('T-PAID', '1.19', 'USD', NOW(3), 'telegram_bot', 'x', NOW(3), 'order-1'),
            ('T-OPEN', '4.50', 'USD', NOW(3), 'telegram_bot', 'y', NULL, NULL)`,
  );
  await pool.query(
    `INSERT INTO ${up.intents} (public_id, order_ref, currency, amount, pay_amount, status, created_at, expires_at, paid_at, trx_id)
     VALUES ('pubid0000000000000001', 'order-1', 'USD', '1.20', '1.19', 'paid', NOW(3), NOW(3), NOW(3), 'T-PAID')`,
  );
  await pool.query(`INSERT INTO ${up.unparsed} (source, source_key, raw_text, received_at) VALUES ('http', 'k1', 'hello', NOW(3))`);
  assert.ok((await indexes(up.intents)).includes('uq_order_ref'));

  const result = await migrate(pool, up, { bootstrap: { khqrTemplate: SHOP_QR_USD, tgChatIds: ['-1001234567890'] } });
  assert.ok(result.merchantId && result.accountId);

  const [m] = await pool.query(`SELECT * FROM ${up.merchants}`);
  assert.equal(m.name, 'BOU BIBI');
  assert.equal(m.code, 'bou-bibi');
  const [a] = await pool.query(`SELECT * FROM ${up.accounts}`);
  assert.equal(a.khqr_identity, '125101107135177');
  assert.equal(String(a.tg_chat_id), '-1001234567890');
  assert.equal(a.status, 'active');
  for (const table of [up.tx, up.intents, up.unparsed]) {
    const [{ n }] = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE merchant_id IS NULL OR account_id IS NULL`);
    assert.equal(Number(n), 0, `${table} rows attached`);
  }
  const [paid] = await pool.query(`SELECT intent_id FROM ${up.tx} WHERE trx_id = 'T-PAID'`);
  const [intent] = await pool.query(`SELECT id FROM ${up.intents} WHERE order_ref = 'order-1'`);
  assert.equal(paid.intent_id, intent.id);

  const intentIdx = await indexes(up.intents);
  assert.ok(!intentIdx.includes('uq_order_ref') && intentIdx.includes('uq_merchant_order'));
  assert.ok(!intentIdx.includes('uq_pending_amount') && intentIdx.includes('uq_account_pending_amount'));
  assert.ok(!(await indexes(up.tx)).includes('uq_claimed_ref'));

  assert.equal(await migrate(pool, up, { bootstrap: { khqrTemplate: SHOP_QR_USD } }), null, 'second run does nothing');
  const [{ n }] = await pool.query(`SELECT COUNT(*) AS n FROM ${up.merchants}`);
  assert.equal(Number(n), 1);
});

test('only one superadmin can exist (enforced by MariaDB)', async (t) => {
  if (!dbOk) return t.skip();
  await pool.query(`INSERT INTO ${fresh.users} (email, name, password_hash, is_superadmin) VALUES ('a@x', 'A', 'h', 1)`);
  await assert.rejects(
    pool.query(`INSERT INTO ${fresh.users} (email, name, password_hash, is_superadmin) VALUES ('b@x', 'B', 'h', 1)`),
    (err) => err.errno === 1062,
  );
  await pool.query(`INSERT INTO ${fresh.users} (email, name, password_hash, is_superadmin) VALUES ('c@x', 'C', 'h', 0), ('d@x', 'D', 'h', 0)`);
});

// ---------- tamper-evident change log ----------

const { GENESIS_HASH, auditRowHash } = await import('../src/audit-chain.js');
const triggersOn = async (table) => (await pool.query(
  'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?', [table],
)).map((r) => r.TRIGGER_NAME);

test('fresh migrate creates the log tables and the chain head', async (t) => {
  if (!dbOk) return t.skip();
  await migrate(pool, fresh);
  await migrate(pool, fresh);
  for (const table of [fresh.requestLog, fresh.auditHead]) {
    assert.equal((await pool.query('SHOW TABLES LIKE ?', [table])).length, 1, `${table} exists`);
  }
  const heads = await pool.query(`SELECT id, last_id, last_hash FROM ${fresh.auditHead}`);
  assert.equal(heads.length, 1);
  assert.equal(Number(heads[0].id), 1);
  assert.equal(heads[0].last_id, null);
  assert.equal(heads[0].last_hash, GENESIS_HASH);
});

test('audit rows cannot be changed or deleted', async (t) => {
  if (!dbOk) return t.skip();
  await migrate(pool, fresh);
  const res = await pool.query(`INSERT INTO ${fresh.audit} (actor_type, action, target) VALUES ('system', 'test.raw', 'a')`);
  const appendOnly = (err) => err.errno === 1644 && /append-only/.test(err.message);
  await assert.rejects(pool.query(`UPDATE ${fresh.audit} SET target = 'x' WHERE id = ?`, [res.insertId]), appendOnly);
  await assert.rejects(pool.query(`DELETE FROM ${fresh.audit} WHERE id = ?`, [res.insertId]), appendOnly);
});

test('existing rows are chained before the triggers go on', async (t) => {
  if (!dbOk) return t.skip();
  await migrate(pool, up);
  for (const name of await triggersOn(up.audit)) await pool.query(`DROP TRIGGER ${name}`);
  const [before] = await pool.query(`SELECT last_hash FROM ${up.auditHead} WHERE id = 1`);
  for (const target of ['a', 'ร้าน😀', null]) {
    await pool.query(`INSERT INTO ${up.audit} (actor_type, action, target, details) VALUES ('system', 'test.legacy', ?, '{"n":1}')`, [target]);
  }
  await migrate(pool, up);
  const rows = await pool.query(
    `SELECT id, DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f') AS at_text, actor_type, actor_id, actor_label, merchant_id, action,
            target, ip, user_agent, request_id, reason, changes, details, prev_hash, hash
       FROM ${up.audit} WHERE action = 'test.legacy' ORDER BY id`,
  );
  assert.equal(rows.length, 3);
  let prev = before.last_hash;
  for (const r of rows) {
    assert.equal(r.prev_hash, prev);
    assert.equal(r.hash, auditRowHash(prev, { ...r, at: r.at_text.slice(0, 23) }));
    prev = r.hash;
  }
  const [head] = await pool.query(`SELECT last_id, last_hash FROM ${up.auditHead} WHERE id = 1`);
  assert.equal(Number(head.last_id), Number(rows[2].id));
  assert.equal(head.last_hash, rows[2].hash);
  assert.equal((await triggersOn(up.audit)).length, 2);
});

test('a backfill that dies half way can simply run again', async (t) => {
  if (!dbOk) return t.skip();
  const { installAuditProtection } = await import('../src/schema.js');
  const { AuditLog } = await import('../src/audit.js');
  const t2 = tableNames(`zzmc_${process.pid}_`);
  try {
    await migrate(pool, t2);
    for (const name of await triggersOn(t2.audit)) await pool.query(`DROP TRIGGER ${name}`);
    const values = Array.from({ length: 300 }, (_, i) => `('system', 'test.legacy', 'r${i}')`).join(', ');
    await pool.query(`INSERT INTO ${t2.audit} (actor_type, action, target) VALUES ${values}`);
    let calls = 0;
    const flaky = (fn) => (...args) => (++calls > 150 ? Promise.reject(new Error('connection lost')) : fn(...args));
    const dying = {
      query: flaky((...a) => pool.query(...a)),
      getConnection: async () => {
        const c = await pool.getConnection();
        return {
          query: flaky((...a) => c.query(...a)), beginTransaction: () => c.beginTransaction(), commit: () => c.commit(),
          rollback: () => c.rollback(), release: () => c.release(),
        };
      },
    };
    await assert.rejects(installAuditProtection(dying, t2));
    await installAuditProtection(pool, t2);
    const quiet = { child: () => quiet, info() {}, warn() {}, error() {} };
    const v = await new AuditLog({ pool, tables: t2, logger: quiet, tzOffsetMinutes: config.db.tzOffsetMinutes }).verify();
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(v.checked, 300);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${Object.values(t2).join(', ')}`);
  }
});

test('a startup migration does not wait a day on a table another session holds', async (t) => {
  if (!dbOk) return t.skip();
  // every pooled connection caps metadata-lock waits (the server default is a day)
  const [{ v }] = await pool.query('SELECT @@SESSION.lock_wait_timeout AS v');
  assert.equal(Number(v), config.db.lockWaitSec);
  assert.ok(config.db.lockWaitSec <= 60);
  const quick = createPool({ ...config.db, poolSize: 1, lockWaitSec: 1 });
  const holder = createPool({ ...config.db, poolSize: 1 });
  const table = `zzlk_${process.pid}_probe`;
  try {
    const [{ v: q }] = await quick.query('SELECT @@SESSION.lock_wait_timeout AS v');
    assert.equal(Number(q), 1, 'the setting follows the config');
    await quick.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, at DATETIME NULL)`);
    const conn = await holder.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(`SELECT * FROM ${table}`); // an open transaction keeps a metadata lock on the table
      const started = Date.now();
      await assert.rejects(quick.query(`ALTER TABLE ${table} ADD KEY IF NOT EXISTS idx_at (at)`), (err) => migrationErrorKind(err) === 'locked');
      assert.ok(Date.now() - started < 5000, 'it gave up quickly');
    } finally {
      await conn.rollback();
      conn.release();
    }
  } finally {
    await quick.query(`DROP TABLE IF EXISTS ${table}`);
    await quick.end();
    await holder.end();
  }
});

test('startup tells a locked table from an unreachable database and from a real failure', () => {
  assert.equal(migrationErrorKind({ code: 'ER_LOCK_WAIT_TIMEOUT', message: 'Lock wait timeout exceeded; try restarting transaction' }), 'locked');
  assert.equal(migrationErrorKind({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:3306' }), 'unreachable');
  assert.equal(migrationErrorKind({ code: 'ER_GET_CONNECTION_TIMEOUT', message: 'pool timeout: failed to retrieve a connection from pool' }), 'unreachable');
  assert.equal(migrationErrorKind({ code: 'ER_PARSE_ERROR', message: 'You have an error in your SQL syntax' }), 'fatal');
});

test('a log table held by another session makes the start retry, never run without its triggers', async (t) => {
  if (!dbOk) return t.skip();
  const { installAuditProtection } = await import('../src/schema.js');
  const t3 = tableNames(`zzml_${process.pid}_`);
  const quick = createPool({ ...config.db, poolSize: 2, lockWaitSec: 1 });
  const holder = createPool({ ...config.db, poolSize: 1 });
  const holding = async (fn) => {
    const conn = await holder.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(`SELECT COUNT(*) FROM ${t3.audit}`); // an open transaction (a SQL client) holds the log table
      return await fn();
    } finally {
      await conn.rollback();
      conn.release();
    }
  };
  try {
    await migrate(pool, t3);
    for (const name of await triggersOn(t3.audit)) await pool.query(`DROP TRIGGER ${name}`);
    await holding(() => assert.rejects(installAuditProtection(quick, t3), (err) => migrationErrorKind(err) === 'locked'));
    assert.equal((await installAuditProtection(quick, t3)).triggers, true, 'released: the triggers go in');
    assert.equal((await triggersOn(t3.audit)).length, 2);
    // with both triggers in place, a start does not need the log table to itself
    assert.equal((await holding(() => installAuditProtection(quick, t3))).triggers, true);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${Object.values(t3).join(', ')}`);
    await quick.end();
    await holder.end();
  }
});
