import { validateTemplate } from './khqr.js';

const TABLE_OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

/** Final structure of every table (fresh installs). Upgrades of older installs: upgradeStatements(). */
export function schemaStatements(t) {
  return [
    `CREATE TABLE IF NOT EXISTS ${t.merchants} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      code          VARCHAR(40) CHARACTER SET ascii NOT NULL,
      name          VARCHAR(150) NOT NULL,
      status        VARCHAR(12) CHARACTER SET ascii NOT NULL DEFAULT 'active' COMMENT 'active | suspended',
      webhook_url   VARCHAR(500) NULL,
      webhook_secret_enc VARCHAR(400) NULL COMMENT 'AES-GCM encrypted',
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_code (code)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.accounts} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      merchant_id   BIGINT UNSIGNED NOT NULL,
      label         VARCHAR(100) NOT NULL,
      khqr_template TEXT NOT NULL,
      khqr_identity VARCHAR(60) CHARACTER SET ascii NOT NULL COMMENT 'ABA merchant id / Bakong account from the QR',
      khqr_name     VARCHAR(100) NOT NULL COMMENT 'merchant name inside the QR, also printed in ABA notifications',
      status        VARCHAR(16) CHARACTER SET ascii NOT NULL DEFAULT 'setup' COMMENT 'setup | waiting_aba | active | disabled',
      tg_chat_id    BIGINT NULL,
      tg_chat_title VARCHAR(200) NULL,
      tg_invite_link VARCHAR(200) NULL,
      tg_alerts     TINYINT(1) NOT NULL DEFAULT 1,
      pairing_code_hash CHAR(64) CHARACTER SET ascii NULL,
      pairing_expires_at DATETIME(3) NULL,
      aba_connected_at DATETIME(3) NULL,
      last_notification_at DATETIME(3) NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_identity (khqr_identity),
      UNIQUE KEY uq_tg_chat (tg_chat_id),
      UNIQUE KEY uq_pairing (pairing_code_hash),
      KEY idx_merchant (merchant_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.users} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      email         VARCHAR(190) NOT NULL,
      name          VARCHAR(150) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      is_superadmin TINYINT(1) NOT NULL DEFAULT 0,
      superadmin_slot TINYINT AS (IF(is_superadmin = 1, 1, NULL)) PERSISTENT COMMENT 'unique -> only one superadmin',
      merchant_id   BIGINT UNSIGNED NULL,
      role          VARCHAR(20) CHARACTER SET ascii NULL COMMENT 'owner | manager | developer | viewer | custom',
      permissions   TEXT NULL COMMENT 'JSON array when role = custom',
      status        VARCHAR(12) CHARACTER SET ascii NOT NULL DEFAULT 'active' COMMENT 'active | disabled',
      must_change_password TINYINT(1) NOT NULL DEFAULT 0,
      totp_secret_enc VARCHAR(400) NULL,
      totp_enabled  TINYINT(1) NOT NULL DEFAULT 0,
      totp_last_step BIGINT NULL,
      failed_logins SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      locked_until  DATETIME(3) NULL,
      last_login_at DATETIME(3) NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_email (email),
      UNIQUE KEY uq_superadmin (superadmin_slot),
      KEY idx_merchant (merchant_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.sessions} (
      id            CHAR(64) CHARACTER SET ascii NOT NULL COMMENT 'sha256 of the cookie value',
      user_id       BIGINT UNSIGNED NOT NULL,
      csrf          VARCHAR(64) CHARACTER SET ascii NOT NULL,
      mfa_ok        TINYINT(1) NOT NULL DEFAULT 0,
      ip            VARCHAR(64) NULL,
      user_agent    VARCHAR(300) NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_seen_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      expires_at    DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_user (user_id),
      KEY idx_expires (expires_at)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.apiKeys} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      merchant_id   BIGINT UNSIGNED NOT NULL,
      key_id        VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      secret_enc    VARCHAR(400) NOT NULL COMMENT 'AES-GCM encrypted signing secret',
      name          VARCHAR(100) NOT NULL,
      ip_allowlist  TEXT NULL COMMENT 'JSON array of IPs / IPv4 CIDRs',
      status        VARCHAR(12) CHARACTER SET ascii NOT NULL DEFAULT 'active' COMMENT 'active | revoked',
      created_by    BIGINT UNSIGNED NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      last_used_at  DATETIME(3) NULL,
      last_used_ip  VARCHAR(64) NULL,
      revoked_at    DATETIME(3) NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_key_id (key_id),
      KEY idx_merchant (merchant_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.idempotency} (
      merchant_id   BIGINT UNSIGNED NOT NULL,
      idem_key      VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      request_hash  CHAR(64) CHARACTER SET ascii NOT NULL,
      status_code   SMALLINT UNSIGNED NULL,
      response      MEDIUMTEXT NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (merchant_id, idem_key),
      KEY idx_created (created_at)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.apiNonces} (
      signature     CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (signature),
      KEY idx_created (created_at)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.audit} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      at            DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      actor_type    VARCHAR(12) CHARACTER SET ascii NOT NULL COMMENT 'user | api_key | system',
      actor_id      BIGINT UNSIGNED NULL,
      actor_label   VARCHAR(190) NULL,
      merchant_id   BIGINT UNSIGNED NULL,
      action        VARCHAR(60) CHARACTER SET ascii NOT NULL,
      target        VARCHAR(190) NULL,
      ip            VARCHAR(64) NULL,
      details       TEXT NULL,
      PRIMARY KEY (id),
      KEY idx_merchant_at (merchant_id, at),
      KEY idx_at (at)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.tx} (
      id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'cursor for after_id',
      merchant_id    BIGINT UNSIGNED NULL COMMENT 'NULL = arrived in a Telegram group not linked yet',
      account_id     BIGINT UNSIGNED NULL,
      trx_id         VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'ABA Trx. ID',
      apv            VARCHAR(20)   NULL,
      amount         DECIMAL(18,2) NOT NULL,
      currency       CHAR(3) CHARACTER SET ascii NOT NULL,
      payer_name     VARCHAR(150)  NULL,
      payer_account  VARCHAR(100)  NULL,
      method         VARCHAR(100)  NULL,
      merchant       VARCHAR(150)  NULL,
      paid_at        DATETIME      NULL COMMENT 'time printed in the notification',
      received_at    DATETIME(3)   NOT NULL COMMENT 'time the notification arrived',
      source         VARCHAR(20) CHARACTER SET ascii NOT NULL,
      tg_chat_id     BIGINT        NULL,
      tg_message_id  BIGINT        NULL,
      raw_text       TEXT          NOT NULL,
      review_flag    VARCHAR(30) CHARACTER SET ascii NULL COMMENT 'set when it must not be matched automatically',
      claimed_at     DATETIME(3)   NULL,
      claimed_ref    VARCHAR(191)  NULL,
      intent_id      BIGINT UNSIGNED NULL,
      created_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_trx_id (trx_id),
      UNIQUE KEY uq_intent (intent_id),
      KEY idx_merchant_received (merchant_id, received_at),
      KEY idx_account_match (account_id, currency, amount, claimed_at, received_at),
      KEY idx_merchant_ref (merchant_id, claimed_ref),
      KEY idx_received_at (received_at),
      KEY idx_tg (tg_chat_id, tg_message_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.unparsed} (
      id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      merchant_id    BIGINT UNSIGNED NULL,
      account_id     BIGINT UNSIGNED NULL,
      source         VARCHAR(20) CHARACTER SET ascii NOT NULL,
      source_key     VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      tg_chat_id     BIGINT        NULL,
      tg_message_id  BIGINT        NULL,
      raw_text       TEXT          NOT NULL,
      received_at    DATETIME(3)   NOT NULL,
      created_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_source_key (source_key),
      KEY idx_tg (tg_chat_id, tg_message_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.intents} (
      id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      merchant_id      BIGINT UNSIGNED NULL,
      account_id       BIGINT UNSIGNED NULL,
      public_id        VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'random id in the payment-page URL',
      order_ref        VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'merchant order id',
      customer_ref     VARCHAR(100)  NULL,
      currency         CHAR(3) CHARACTER SET ascii NOT NULL,
      amount           DECIMAL(18,2) NOT NULL COMMENT 'order total',
      pay_amount       DECIMAL(18,2) NOT NULL COMMENT 'unique amount the customer pays',
      status           VARCHAR(10) CHARACTER SET ascii NOT NULL COMMENT 'pending | paid | expired | cancelled',
      pending_slot     TINYINT       NULL COMMENT '1 while pending: (account, currency, pay_amount) unique among pending',
      qr_string        TEXT          NULL,
      qr_md5           CHAR(32) CHARACTER SET ascii NULL,
      return_url       VARCHAR(500)  NULL,
      metadata         TEXT          NULL,
      created_via      VARCHAR(40) CHARACTER SET ascii NULL COMMENT 'api key id that created it',
      renewals         SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      created_at       DATETIME(3)   NOT NULL,
      expires_at       DATETIME(3)   NOT NULL,
      paid_at          DATETIME(3)   NULL,
      trx_id           VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,
      matched_by       VARCHAR(10) CHARACTER SET ascii NULL COMMENT 'auto | manual',
      webhook_status   VARCHAR(10) CHARACTER SET ascii NULL COMMENT 'pending | sent | failed',
      webhook_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      webhook_next_at  DATETIME(3)   NULL,
      webhook_error    VARCHAR(255)  NULL,
      updated_at       DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_public_id (public_id),
      UNIQUE KEY uq_merchant_order (merchant_id, order_ref),
      UNIQUE KEY uq_account_pending_amount (account_id, currency, pay_amount, pending_slot),
      UNIQUE KEY uq_trx_id (trx_id),
      KEY idx_status_expires (status, expires_at),
      KEY idx_customer (customer_ref, status),
      KEY idx_webhook (webhook_status, webhook_next_at),
      KEY idx_merchant_created (merchant_id, created_at)
    ) ${TABLE_OPTIONS}`,
  ];
}

/** Brings tables created by the single-shop version up to the multi-merchant structure (idempotent). */
export function upgradeStatements(t) {
  return [
    `ALTER TABLE ${t.tx}
       ADD COLUMN IF NOT EXISTS merchant_id BIGINT UNSIGNED NULL AFTER id,
       ADD COLUMN IF NOT EXISTS account_id BIGINT UNSIGNED NULL AFTER merchant_id,
       ADD COLUMN IF NOT EXISTS review_flag VARCHAR(30) CHARACTER SET ascii NULL AFTER raw_text,
       ADD COLUMN IF NOT EXISTS intent_id BIGINT UNSIGNED NULL AFTER claimed_ref`,
    `ALTER TABLE ${t.tx} DROP INDEX IF EXISTS uq_claimed_ref`,
    `ALTER TABLE ${t.tx} ADD UNIQUE KEY IF NOT EXISTS uq_intent (intent_id)`,
    `ALTER TABLE ${t.tx} ADD KEY IF NOT EXISTS idx_merchant_received (merchant_id, received_at)`,
    `ALTER TABLE ${t.tx} ADD KEY IF NOT EXISTS idx_account_match (account_id, currency, amount, claimed_at, received_at)`,
    `ALTER TABLE ${t.tx} ADD KEY IF NOT EXISTS idx_merchant_ref (merchant_id, claimed_ref)`,
    `ALTER TABLE ${t.unparsed}
       ADD COLUMN IF NOT EXISTS merchant_id BIGINT UNSIGNED NULL AFTER id,
       ADD COLUMN IF NOT EXISTS account_id BIGINT UNSIGNED NULL AFTER merchant_id`,
    `ALTER TABLE ${t.intents}
       ADD COLUMN IF NOT EXISTS merchant_id BIGINT UNSIGNED NULL AFTER id,
       ADD COLUMN IF NOT EXISTS account_id BIGINT UNSIGNED NULL AFTER merchant_id,
       ADD COLUMN IF NOT EXISTS created_via VARCHAR(40) CHARACTER SET ascii NULL AFTER metadata`,
    `ALTER TABLE ${t.intents} DROP INDEX IF EXISTS uq_order_ref`,
    `ALTER TABLE ${t.intents} ADD UNIQUE KEY IF NOT EXISTS uq_merchant_order (merchant_id, order_ref)`,
    `ALTER TABLE ${t.intents} DROP INDEX IF EXISTS uq_pending_amount`,
    `ALTER TABLE ${t.intents} ADD UNIQUE KEY IF NOT EXISTS uq_account_pending_amount (account_id, currency, pay_amount, pending_slot)`,
    `ALTER TABLE ${t.intents} ADD KEY IF NOT EXISTS idx_merchant_created (merchant_id, created_at)`,
  ];
}

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/**
 * Single-shop installs: turn the existing shop (KHQR_TEMPLATE + TG_CHAT_IDS) into merchant #1 and
 * attach all existing rows to it. Runs only while there are no merchants yet.
 */
export async function bootstrapLegacyMerchant(pool, t, { khqrTemplate, tgChatIds = [], logger }) {
  const [{ n }] = await pool.query(`SELECT COUNT(*) AS n FROM ${t.merchants}`);
  if (Number(n) > 0) return null;
  const [{ c }] = await pool.query(`SELECT (SELECT COUNT(*) FROM ${t.tx}) + (SELECT COUNT(*) FROM ${t.intents}) AS c`);
  if (!khqrTemplate) {
    if (Number(c) > 0) logger?.warn('existing payments are not attached to a merchant: set KHQR_TEMPLATE once to migrate them');
    return null;
  }
  const info = validateTemplate(khqrTemplate);
  const identity = info.merchantId ?? info.accountId;
  const chatId = tgChatIds[0] ? Number(tgChatIds[0]) : null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const m = await conn.query(`INSERT INTO ${t.merchants} (code, name) VALUES (?, ?)`,
      [slugify(info.merchantName) || 'merchant-1', info.merchantName]);
    const a = await conn.query(
      `INSERT INTO ${t.accounts} (merchant_id, label, khqr_template, khqr_identity, khqr_name, status, tg_chat_id, aba_connected_at)
       VALUES (?, 'ABA', ?, ?, ?, ?, ?, ?)`,
      [m.insertId, khqrTemplate, identity, info.merchantName, chatId ? 'active' : 'setup', chatId, chatId ? new Date() : null],
    );
    for (const table of [t.tx, t.unparsed, t.intents]) {
      await conn.query(`UPDATE ${table} SET merchant_id = ?, account_id = ? WHERE merchant_id IS NULL`, [m.insertId, a.insertId]);
    }
    await conn.query(
      `UPDATE ${t.tx} x JOIN ${t.intents} i ON i.trx_id = x.trx_id SET x.intent_id = i.id WHERE x.intent_id IS NULL AND i.status = 'paid'`,
    );
    await conn.commit();
    logger?.info({ merchant: info.merchantName, merchantId: Number(m.insertId), accountId: Number(a.insertId) }, 'existing shop migrated to merchant #1');
    return { merchantId: Number(m.insertId), accountId: Number(a.insertId) };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export async function migrate(pool, tables, options = {}) {
  for (const sql of schemaStatements(tables)) await pool.query(sql);
  for (const sql of upgradeStatements(tables)) await pool.query(sql);
  if (options.bootstrap) return bootstrapLegacyMerchant(pool, tables, options.bootstrap);
  return null;
}
