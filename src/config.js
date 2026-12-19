import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Real environment variables win over .env (process.loadEnvFile never overrides).
const envFile = process.env.ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const str = (name, def = '') => (process.env[name] ?? def).trim();
const list = (name) => str(name).split(',').map((s) => s.trim()).filter(Boolean);
const bool = (name, def) => {
  const raw = str(name).toLowerCase();
  return raw === '' ? def : ['1', 'true', 'yes', 'on'].includes(raw);
};
function int(name, def) {
  const raw = str(name);
  if (raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer (got "${raw}")`);
  return n;
}

/** '+07:00' -> 420 (minutes east of UTC) */
export function parseOffset(value, name = 'timezone') {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!m) throw new Error(`${name} must look like +07:00 (got "${value}")`);
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

const dbTimezone = str('DB_TIMEZONE', '+07:00');
const abaTimezone = str('ABA_TIMEZONE', '+07:00');
const tablePrefix = str('DB_TABLE_PREFIX');
const httpPort = int('PORT', 3000);
if (!/^[A-Za-z0-9_]*$/.test(tablePrefix)) throw new Error('DB_TABLE_PREFIX may only contain letters, digits and _');

export const config = {
  logLevel: str('LOG_LEVEL', 'info'),
  db: {
    host: str('DB_HOST', '127.0.0.1'),
    port: int('DB_PORT', 3306),
    database: str('DB_NAME'),
    user: str('DB_USER'),
    password: process.env.DB_PASSWORD ?? '',
    poolSize: int('DB_POOL_SIZE', 10),
    // seconds a statement waits for a table another session holds (MariaDB's default is a day)
    lockWaitSec: int('DB_LOCK_WAIT_TIMEOUT', 30),
    timezone: dbTimezone,
    tzOffsetMinutes: parseOffset(dbTimezone, 'DB_TIMEZONE'),
    tablePrefix,
  },
  http: {
    host: str('HOST', '0.0.0.0'),
    port: httpPort,
    // address customers use to open payment pages, e.g. https://pay.yourshop.com
    publicBaseUrl: str('PUBLIC_BASE_URL', `http://localhost:${httpPort}`),
    // who may set X-Forwarded-For: loopback / uniquelocal / cloudflare / IPs / CIDRs, or true (anyone) / false
    trustProxy: str('TRUST_PROXY', 'loopback,uniquelocal,cloudflare'),
  },
  // Payment requests: unique amount per order + one-time KHQR with that amount locked
  intents: {
    // single-shop installs only: imported once as the first merchant's ABA account (see schema.js)
    khqrTemplate: str('KHQR_TEMPLATE'),
    ttlSec: int('INTENT_TTL_SEC', 600),
    maxTtlSec: int('INTENT_MAX_TTL_SEC', 1800),
    slots: int('INTENT_SLOTS', 10),
    direction: ['up', 'both'].includes(str('INTENT_AMOUNT_DIRECTION', 'down')) ? str('INTENT_AMOUNT_DIRECTION') : 'down',
    graceSec: int('INTENT_MATCH_GRACE_SEC', 180),
    // a payment up to this many minutes after its QR expired still pays that order, when no other order had that
    // amount in the meantime (0 = never: every late payment waits for review)
    lateMatchMin: int('INTENT_LATE_MATCH_MIN', 30),
    maxPendingPerCustomer: int('INTENT_MAX_PENDING_PER_CUSTOMER', 3),
    alertAllUnmatched: bool('ALERT_ALL_UNMATCHED', false),
  },
  security: {
    masterKey: str('MASTER_KEY'), // 32 random bytes, base64 (npm run genkey). Encrypts secrets stored in the DB.
    sessionIdleMin: int('SESSION_IDLE_MIN', 30),
    sessionMaxHours: int('SESSION_MAX_HOURS', 12),
    cookieSecure: bool('COOKIE_SECURE', true),
    apiClockSkewSec: int('API_CLOCK_SKEW_SEC', 300),
  },
  webhook: {
    // only for local testing: let webhooks reach localhost / private network addresses
    allowPrivate: bool('WEBHOOK_ALLOW_PRIVATE', false),
  },
  logs: {
    // HTTP request log retention; the change log (pf_audit) is kept forever
    requestLogDays: int('REQUEST_LOG_DAYS', 180),
  },
  // the superadmin's shop tools (moving an account, deleting a shop) keep a JSON copy of every row they touch here
  backups: {
    dir: path.resolve(ROOT, str('BACKUP_DIR', './data/backups')),
  },
  alerts: {
    // platform staff chat: payments that need review, unreadable ABA messages, webhook failures
    chatId: str('TG_ALERT_CHAT_ID'),
  },
  fx: {
    // exchange rates (base USD) for the baht totals of the superadmin's Telegram fee report; empty = no baht
    ratesUrl: str('FX_RATES_URL', 'https://open.er-api.com/v6/latest/USD'),
  },
  aba: {
    // ABA prints local Cambodia time ("Nov 30, 05:02 PM") without a year or zone.
    tzOffsetMinutes: parseOffset(abaTimezone, 'ABA_TIMEZONE'),
  },
  tg: {
    // bot mode (recommended): a normal bot that is admin in the ABA group, Bot API 10.0+
    botToken: str('TG_BOT_TOKEN'),
    // user mode (fallback, e.g. notifications in a private chat with the ABA bot)
    apiId: int('TG_API_ID', 0),
    apiHash: str('TG_API_HASH'),
    sessionFile: path.resolve(ROOT, str('TG_SESSION_FILE', './data/telegram.session')),
    // single-shop installs only (migrated into merchant #1); merchants link their own groups in the console
    chatIds: list('TG_CHAT_IDS'),
    // trusted ABA notification bots; default = the official "PayWay by ABA" bot
    senderIds: list('TG_SENDER_IDS').length ? list('TG_SENDER_IDS') : ['1148497258'],
    // trusted Woori Bank alert bot ids; empty = @Woori_WON_Alert_bot is known by its username until its id is set here
    wooriSenderIds: list('TG_WOORI_SENDER_IDS'),
    pollIntervalSec: int('TG_POLL_INTERVAL_SEC', 15),
    backfillLimit: int('TG_BACKFILL_LIMIT', 200),
  },
};

export function tableNames(prefix = config.db.tablePrefix) {
  return {
    tx: `${prefix}aba_transactions`,
    unparsed: `${prefix}aba_unparsed`,
    intents: `${prefix}aba_payment_intents`,
    merchants: `${prefix}pf_merchants`,
    accounts: `${prefix}pf_accounts`,
    users: `${prefix}pf_users`,
    sessions: `${prefix}pf_sessions`,
    apiKeys: `${prefix}pf_api_keys`,
    idempotency: `${prefix}pf_idempotency`,
    apiNonces: `${prefix}pf_api_nonces`,
    audit: `${prefix}pf_audit`,
    auditHead: `${prefix}pf_audit_head`,
    requestLog: `${prefix}pf_request_log`,
    settings: `${prefix}pf_settings`,
    tgOutbox: `${prefix}pf_tg_outbox`,
    shopGroups: `${prefix}pf_shop_groups`,
  };
}
