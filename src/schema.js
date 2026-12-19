import { validateTemplate } from './khqr.js';
import { GENESIS_HASH, auditRowHash } from './audit-chain.js';
import { INITIAL_FEE_RATE } from './fees.js';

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
      fee_rate      DECIMAL(6,3) NULL COMMENT 'platform fee % of each received payment for this shop (superadmin only); NULL = the platform default',
      group_id      BIGINT UNSIGNED NULL COMMENT 'pf_shop_groups.id: one group per shop (staff can be given a group); NULL = none',
      PRIMARY KEY (id),
      UNIQUE KEY uq_code (code),
      KEY idx_group (group_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.shopGroups} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      name          VARCHAR(100) NOT NULL COMMENT 'unique whatever the case',
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uq_name (name)
    ) ${TABLE_OPTIONS} COMMENT='groups of shops the superadmin gives platform staff (a shop is in one group at most)'`,
    `CREATE TABLE IF NOT EXISTS ${t.accounts} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      merchant_id   BIGINT UNSIGNED NOT NULL,
      bank          VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'ABA | WOORI, from the Bakong account in the QR',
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
      role          VARCHAR(20) CHARACTER SET ascii NULL COMMENT 'shop: owner | manager | developer | viewer | custom; platform staff: platform_admin | platform_support | platform_finance | platform_custom',
      permissions   TEXT NULL COMMENT 'JSON array when role = custom or platform_custom',
      merchant_ids  TEXT NULL COMMENT 'platform staff: JSON array of the only shops they may see; NULL = every shop',
      group_ids     TEXT NULL COMMENT 'platform staff: JSON array of shop groups they see too; both NULL = every shop',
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
      user_agent    VARCHAR(300) NULL,
      request_id    VARCHAR(32) CHARACTER SET ascii NULL,
      reason        VARCHAR(500) NULL,
      changes       TEXT NULL COMMENT 'JSON {field: [old, new]}',
      details       TEXT NULL,
      prev_hash     CHAR(64) CHARACTER SET ascii NULL,
      hash          CHAR(64) CHARACTER SET ascii NULL COMMENT 'sha256(prev_hash + row): edits/deletes break the chain',
      PRIMARY KEY (id),
      KEY idx_merchant_at (merchant_id, at),
      KEY idx_at (at),
      KEY idx_actor (actor_type, actor_id, at),
      KEY idx_action (action, at),
      KEY idx_request (request_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.auditHead} (
      id            TINYINT UNSIGNED NOT NULL,
      last_id       BIGINT UNSIGNED NULL,
      last_hash     CHAR(64) CHARACTER SET ascii NOT NULL,
      PRIMARY KEY (id)
    ) ${TABLE_OPTIONS} COMMENT='one row: end of the audit hash chain (also the lock that serialises writers)'`,
    `CREATE TABLE IF NOT EXISTS ${t.requestLog} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      at            DATETIME(3) NOT NULL,
      request_id    VARCHAR(32) CHARACTER SET ascii NULL,
      kind          VARCHAR(12) CHARACTER SET ascii NOT NULL COMMENT 'console | api | pay | public | webhook_out',
      method        VARCHAR(8) CHARACTER SET ascii NOT NULL,
      path          VARCHAR(300) NOT NULL,
      status        SMALLINT UNSIGNED NULL,
      duration_ms   INT UNSIGNED NULL,
      ip            VARCHAR(64) NULL,
      user_agent    VARCHAR(300) NULL,
      actor_type    VARCHAR(12) CHARACTER SET ascii NULL,
      actor_id      BIGINT UNSIGNED NULL,
      actor_label   VARCHAR(190) NULL,
      merchant_id   BIGINT UNSIGNED NULL,
      error_code    VARCHAR(60) CHARACTER SET ascii NULL,
      summary       VARCHAR(300) NULL,
      background    TINYINT(1) NOT NULL DEFAULT 0,
      PRIMARY KEY (id),
      KEY idx_at (at),
      KEY idx_merchant_at (merchant_id, at),
      KEY idx_actor_at (actor_type, actor_id, at),
      KEY idx_request (request_id)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.settings} (
      name          VARCHAR(60) CHARACTER SET ascii NOT NULL,
      value         VARCHAR(500) NOT NULL,
      updated_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (name)
    ) ${TABLE_OPTIONS} COMMENT='platform settings (superadmin only), e.g. fee_rate: the fee % of every shop without its own'`,
    `CREATE TABLE IF NOT EXISTS ${t.tx} (
      id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'cursor for after_id',
      merchant_id    BIGINT UNSIGNED NULL COMMENT 'NULL = arrived in a Telegram group not linked yet',
      account_id     BIGINT UNSIGNED NULL,
      bank           VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank whose Telegram bot sent it: ABA | WOORI',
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
      reviewed_at    DATETIME(3)   NULL,
      reviewed_by    BIGINT UNSIGNED NULL,
      review_note    VARCHAR(500)  NULL,
      claimed_at     DATETIME(3)   NULL,
      claimed_ref    VARCHAR(191)  NULL,
      intent_id      BIGINT UNSIGNED NULL,
      created_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      fee            DECIMAL(18,2) NULL COMMENT 'platform fee, locked when the payment reached its shop (superadmin only); NULL = none',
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
      bank           VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank whose Telegram bot sent it: ABA | WOORI',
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
      bank             VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank of its account: ABA | WOORI',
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
      webhook_event    VARCHAR(40) CHARACTER SET ascii NULL COMMENT 'payment.paid | payment.unlinked',
      webhook_seq      INT UNSIGNED  NOT NULL DEFAULT 0 COMMENT 'bumped on every link/unlink: unique event ids',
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
      KEY idx_merchant_created (merchant_id, created_at),
      KEY idx_created (created_at)
    ) ${TABLE_OPTIONS}`,
    `CREATE TABLE IF NOT EXISTS ${t.tgOutbox} (
      id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      chat_id       BIGINT NOT NULL COMMENT 'Telegram chat: a shop group or the platform chat',
      merchant_id   BIGINT UNSIGNED NULL,
      kind          VARCHAR(10) CHARACTER SET ascii NOT NULL COMMENT 'paid (merged with the other paid notices of its chat) | text',
      body          TEXT NOT NULL COMMENT 'paid: JSON of the order and payment; text: the message',
      status        VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'pending' COMMENT 'pending | sent | failed | expired | dropped',
      attempts      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      next_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      claim_token   CHAR(16) CHARACTER SET ascii NULL COMMENT 'the sender working on it (until claim_until)',
      claim_until   DATETIME(3) NULL,
      last_error    VARCHAR(255) NULL,
      created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      sent_at       DATETIME(3) NULL,
      tg_message_id BIGINT NULL,
      PRIMARY KEY (id),
      KEY idx_due (status, next_at),
      KEY idx_chat (chat_id, status),
      KEY idx_created (created_at)
    ) ${TABLE_OPTIONS} COMMENT='Telegram messages the platform sends, kept until sent: a restart or a Telegram outage loses none'`,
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
    // self-service + tamper-evident logs
    `ALTER TABLE ${t.audit}
       ADD COLUMN IF NOT EXISTS user_agent VARCHAR(300) NULL AFTER ip,
       ADD COLUMN IF NOT EXISTS request_id VARCHAR(32) CHARACTER SET ascii NULL AFTER user_agent,
       ADD COLUMN IF NOT EXISTS reason VARCHAR(500) NULL AFTER request_id,
       ADD COLUMN IF NOT EXISTS changes TEXT NULL AFTER reason,
       ADD COLUMN IF NOT EXISTS prev_hash CHAR(64) CHARACTER SET ascii NULL AFTER details,
       ADD COLUMN IF NOT EXISTS hash CHAR(64) CHARACTER SET ascii NULL AFTER prev_hash`,
    `ALTER TABLE ${t.audit} ADD KEY IF NOT EXISTS idx_actor (actor_type, actor_id, at)`,
    `ALTER TABLE ${t.audit} ADD KEY IF NOT EXISTS idx_action (action, at)`,
    `ALTER TABLE ${t.audit} ADD KEY IF NOT EXISTS idx_request (request_id)`,
    `ALTER TABLE ${t.tx}
       ADD COLUMN IF NOT EXISTS reviewed_at DATETIME(3) NULL AFTER review_flag,
       ADD COLUMN IF NOT EXISTS reviewed_by BIGINT UNSIGNED NULL AFTER reviewed_at,
       ADD COLUMN IF NOT EXISTS review_note VARCHAR(500) NULL AFTER reviewed_by`,
    `ALTER TABLE ${t.intents} ADD COLUMN IF NOT EXISTS webhook_event VARCHAR(40) CHARACTER SET ascii NULL AFTER webhook_status`,
    `ALTER TABLE ${t.intents} ADD COLUMN IF NOT EXISTS webhook_seq INT UNSIGNED NOT NULL DEFAULT 0 AFTER webhook_event`,
    // all-shops request counts by creation time (idx_merchant_created starts with the shop)
    `ALTER TABLE ${t.intents} ADD KEY IF NOT EXISTS idx_created (created_at)`,
    // platform fees (superadmin only): a % of each received payment — the platform default (settings fee_rate) or
    // the shop's own rate — locked on each payment as it reaches its shop. Payments stored before fees existed keep
    // NULL (no fee). The fixed per-payment amounts of df8be5e (fee_usd, fee_khr) are gone.
    `ALTER TABLE ${t.merchants} DROP COLUMN IF EXISTS fee_usd, DROP COLUMN IF EXISTS fee_khr`,
    `ALTER TABLE ${t.merchants}
       ADD COLUMN IF NOT EXISTS fee_rate DECIMAL(6,3) NULL COMMENT 'platform fee % of each received payment for this shop (superadmin only); NULL = the platform default' AFTER created_at`,
    // the default every shop starts with (kept as it is once set: the superadmin changes it in the console)
    `INSERT IGNORE INTO ${t.settings} (name, value) VALUES ('fee_rate', '${INITIAL_FEE_RATE}')`,
    `ALTER TABLE ${t.tx}
       ADD COLUMN IF NOT EXISTS fee DECIMAL(18,2) NULL COMMENT 'platform fee, locked when the payment reached its shop (superadmin only); NULL = none' AFTER created_at`,
    // Woori Bank next to ABA: the bank of each account (from its QR), of each stored message (from the bot that sent
    // it) and of each payment request (its account's). Everything stored before is ABA.
    `ALTER TABLE ${t.accounts}
       ADD COLUMN IF NOT EXISTS bank VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'ABA | WOORI, from the Bakong account in the QR' AFTER merchant_id`,
    `ALTER TABLE ${t.tx}
       ADD COLUMN IF NOT EXISTS bank VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank whose Telegram bot sent it: ABA | WOORI' AFTER account_id`,
    `ALTER TABLE ${t.unparsed}
       ADD COLUMN IF NOT EXISTS bank VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank whose Telegram bot sent it: ABA | WOORI' AFTER account_id`,
    `ALTER TABLE ${t.intents}
       ADD COLUMN IF NOT EXISTS bank VARCHAR(10) CHARACTER SET ascii NOT NULL DEFAULT 'ABA' COMMENT 'bank of its account: ABA | WOORI' AFTER account_id`,
    // platform staff the superadmin limits to some shops (everyone before sees every shop: NULL)
    `ALTER TABLE ${t.users}
       ADD COLUMN IF NOT EXISTS merchant_ids TEXT NULL COMMENT 'platform staff: JSON array of the only shops they may see; NULL = every shop' AFTER permissions`,
    // shop groups: a shop is in one group at most; staff may be given groups next to single shops
    `ALTER TABLE ${t.merchants}
       ADD COLUMN IF NOT EXISTS group_id BIGINT UNSIGNED NULL COMMENT 'pf_shop_groups.id: one group per shop (staff can be given a group); NULL = none' AFTER fee_rate`,
    `ALTER TABLE ${t.merchants} ADD KEY IF NOT EXISTS idx_group (group_id)`,
    `ALTER TABLE ${t.users}
       ADD COLUMN IF NOT EXISTS group_ids TEXT NULL COMMENT 'platform staff: JSON array of shop groups they see too; both NULL = every shop' AFTER merchant_ids`,
  ];
}

const noLog = { info() {}, warn() {}, error() {} };

/**
 * Makes pf_audit append-only: hashes any rows written before the chain existed (in id order, continuing
 * from the head), then installs triggers that reject UPDATE and DELETE. The backfill only runs while the
 * triggers are absent. A database user without TRIGGER rights gets a warning; the chain still exposes edits.
 */
export async function installAuditProtection(pool, t, logger = noLog) {
  await pool.query(`INSERT IGNORE INTO ${t.auditHead} (id, last_id, last_hash) VALUES (1, NULL, ?)`, [GENESIS_HASH]);
  const existing = await pool.query(
    'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?',
    [t.audit],
  );
  let backfilled = 0;
  if (existing.length === 0) {
    // One transaction holding the chain-head lock: a crash rolls back to a clean state (the next start simply
    // runs it again) and a second process starting at the same moment waits instead of hashing the same rows.
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [head] = await conn.query(`SELECT last_id, last_hash FROM ${t.auditHead} WHERE id = 1 FOR UPDATE`);
      let prev = head.last_hash;
      const startId = head.last_id == null ? 0 : Number(head.last_id);
      let lastId = startId;
      for (let more = true; more;) {
        const rows = await conn.query(
          `SELECT id, DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f') AS at_text, actor_type, actor_id, actor_label, merchant_id,
                  action, target, ip, user_agent, request_id, reason, changes, details, hash
             FROM ${t.audit} WHERE id > ? ORDER BY id LIMIT 500`,
          [lastId],
        );
        more = rows.length === 500;
        for (const r of rows) {
          if (r.hash) {
            more = false; // already chained: nothing older is left to add
            break;
          }
          const hash = auditRowHash(prev, { ...r, at: r.at_text.slice(0, 23) });
          await conn.query(`UPDATE ${t.audit} SET prev_hash = ?, hash = ? WHERE id = ?`, [prev, hash, r.id]);
          prev = hash;
          lastId = Number(r.id);
          backfilled++;
        }
      }
      if (lastId !== startId) await conn.query(`UPDATE ${t.auditHead} SET last_id = ?, last_hash = ? WHERE id = 1`, [lastId, prev]);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (backfilled) logger.info({ rows: backfilled }, 'existing audit rows added to the hash chain');
  }
  let triggers = true;
  const have = new Set(existing.map((r) => r.TRIGGER_NAME));
  try {
    for (const [suffix, event] of [['no_update', 'UPDATE'], ['no_delete', 'DELETE']]) {
      // already there: no start needs the log table to itself (CREATE TRIGGER waits for every open transaction on it)
      if (have.has(`${t.audit}_${suffix}`)) continue;
      await pool.query(
        `CREATE TRIGGER IF NOT EXISTS ${t.audit}_${suffix} BEFORE ${event} ON ${t.audit} FOR EACH ROW
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit log is append-only'`,
      );
    }
  } catch (err) {
    // another session holds the log table, or the database went away: the start retries rather than run without them
    if (migrationErrorKind(err) !== 'fatal') throw err;
    triggers = false;
    logger.warn({ err: err.message }, 'audit log triggers not installed (no TRIGGER privilege?): edits are still detectable by the hash chain');
  }
  return { backfilled, triggers };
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

/**
 * Why a startup migration failed: 'locked' (another session holds a table: retry), 'unreachable' (no database
 * yet: retry) or 'fatal'.
 */
export function migrationErrorKind(err) {
  const text = `${err?.code} ${err?.message}`;
  if (/ER_LOCK_WAIT_TIMEOUT|Lock wait timeout/i.test(text)) return 'locked';
  if (/ECONN|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|ER_CON_COUNT|pool timeout/i.test(text)) return 'unreachable';
  return 'fatal';
}

export async function migrate(pool, tables, options = {}) {
  for (const sql of schemaStatements(tables)) await pool.query(sql);
  for (const sql of upgradeStatements(tables)) await pool.query(sql);
  await installAuditProtection(pool, tables, options.logger ?? options.bootstrap?.logger ?? noLog);
  if (options.bootstrap) return bootstrapLegacyMerchant(pool, tables, options.bootstrap);
  return null;
}
