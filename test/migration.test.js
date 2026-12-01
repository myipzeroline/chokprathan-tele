// Upgrade path from the single-shop schema + fresh installs, against the MariaDB in .env (throw-away tables).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_TABLE_PREFIX = `zzmg_${process.pid}_`;
const { config, tableNames } = await import('../src/config.js');
const { createPool } = await import('../src/db.js');
const { migrate } = await import('../src/schema.js');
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
