import pino from 'pino';
import { BRAND } from './brand.js';
import { config, tableNames } from './config.js';
import { createPool } from './db.js';
import { migrate, migrationErrorKind } from './schema.js';
import { Repo } from './repo.js';
import { Doorbell } from './doorbell.js';
import { IngestPipeline } from './pipeline.js';
import { buildApi } from './api.js';
import { TelegramBotCollector, TelegramBotApi, telegramBotConfigProblem } from './telegram-bot.js';
import { TelegramGroupCreator, groupCreatorProblem } from './tg-system.js';
import { PaymentIntents } from './intents.js';
import { WebhookDispatcher } from './webhook.js';
import { TelegramAlerts, reviewRouter, paidMessage } from './alerts.js';
import { TelegramOutbox } from './tg-outbox.js';
import { TelegramPanel } from './tg-panel.js';
import { createVault } from './security.js';
import { AuditLog } from './audit.js';
import { UserService } from './users.js';
import { MerchantService } from './merchants.js';
import { ApiKeyService } from './apikeys.js';
import { Reports } from './reports.js';
import { RequestLog } from './request-log.js';
import { TransactionAdmin } from './transactions.js';
import { Maintenance } from './maintenance.js';
import { FeeTelegram } from './fee-telegram.js';
import { FxRates } from './fx.js';
import { ShopAdmin } from './shop-admin.js';

const logger = pino({ level: config.logLevel });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GramJS occasionally rejects promises from its internal update loop (e.g. "TIMEOUT") and reconnects
// by itself; log those instead of letting Node kill the whole service.
process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled promise rejection'));

const fatal = (msg) => {
  logger.fatal(msg);
  process.exit(1);
};

let vault;
try {
  vault = createVault(config.security.masterKey);
} catch (err) {
  fatal(`MASTER_KEY: ${err.message}. Create one with: npm run genkey`);
}

const tables = tableNames();
const tz = config.db.tzOffsetMinutes;
const pool = createPool(config.db);

for (let attempt = 1; ; attempt++) {
  try {
    // CREATE TABLE IF NOT EXISTS + idempotent upgrades: safe on every start. A single-shop install
    // (KHQR_TEMPLATE + TG_CHAT_IDS) becomes merchant #1 the first time.
    await migrate(pool, tables, {
      bootstrap: { khqrTemplate: config.intents.khqrTemplate, tgChatIds: config.tg.chatIds, logger },
    });
    break;
  } catch (err) {
    const kind = migrationErrorKind(err);
    if (attempt >= 3 && kind === 'fatal') fatal(`database migration failed: ${err.message}`);
    logger.error({ err, attempt }, kind === 'locked'
      ? 'a table is held by another database session (an open transaction in a SQL client, a dump); close it, retrying in 5s'
      : kind === 'unreachable' ? 'database not reachable, retrying in 5s' : 'database migration failed, retrying in 5s');
    await sleep(5000);
  }
}

const botApi = config.tg.botToken ? new TelegramBotApi(config.tg.botToken) : null;
// every message the platform sends goes through a queue in MariaDB (pf_tg_outbox): nothing is lost on a restart or
// a Telegram outage, a group's waiting paid notices go out as one message, and no error makes the sender wait
const outbox = botApi ? new TelegramOutbox({ pool, tables, api: botApi, logger, render: { paid: paidMessage }, tzOffsetMinutes: tz }) : null;
// a suspended shop gets no Telegram messages (paid notices, reviews, webhook failures)
const alerts = outbox ? new TelegramAlerts({
  outbox, platformChatId: config.alerts.chatId, logger, isMuted: async (merchantId) => (await merchants.getRow(merchantId))?.status === 'suspended',
}) : null;

const audit = new AuditLog({
  pool, tables, logger, tzOffsetMinutes: tz,
  onFailure: ({ action }) => alerts?.systemThrottled('audit-failure', `⚠️ เขียน log ไม่สำเร็จ: ${action}`),
});
const requestLog = new RequestLog({ pool, tables, logger, tzOffsetMinutes: tz });
requestLog.start();
const txAdmin = new TransactionAdmin({ pool, tables, tzOffsetMinutes: tz, logger });
const users = new UserService({ pool, tables, vault, settings: config.security, tzOffsetMinutes: tz, logger, audit, issuer: BRAND.name });
const merchants = new MerchantService({ pool, tables, vault, tzOffsetMinutes: tz, logger, audit, users });
// the superadmin's account moves and shop deletes, with their backups
const shopAdmin = new ShopAdmin({ pool, tables, audit, merchants, backupDir: config.backups.dir, logger });
const apiKeys = new ApiKeyService({ pool, tables, vault, settings: config.security, tzOffsetMinutes: tz, logger, audit });
const reports = new Reports({ pool, tables, tzOffsetMinutes: tz });

const repo = new Repo(pool, { tables, tzOffsetMinutes: tz });
const doorbell = new Doorbell();
const pipeline = new IngestPipeline({
  repo, doorbell, logger, tzOffsetMinutes: config.aba.tzOffsetMinutes, onUnparsed: (m) => alerts?.unparsed(m),
});

const merchantName = async (id) => (id ? (await merchants.getRow(id).catch(() => null))?.name ?? null : null);
// money that needs review: the platform chat, and the shop's own group (when that group gets notices)
const routeReview = alerts ? reviewRouter({ alerts, merchants }) : null;

// Payment requests (unique amount per ABA account + one-time KHQR) -> automatic matching, webhook, alerts
const intentBell = new Doorbell();
let webhook = null;
const intents = new PaymentIntents({
  pool, tables, logger,
  tzOffsetMinutes: tz,
  settings: config.intents,
  publicBaseUrl: config.http.publicBaseUrl,
  bell: intentBell,
  txBell: doorbell,
  hooks: {
    onPaid: (intent, tx) => {
      webhook?.kick();
      if (!alerts) return;
      merchants.accountRow(intent.account_id, intent.merchant_id)
        .then((a) => {
          if (a.tg_chat_id != null && a.tg_alerts) alerts.paid(String(a.tg_chat_id), intent, tx);
        })
        .catch((err) => logger.warn({ err: err.message }, 'paid alert skipped'));
    },
    onReview: (r) => {
      if (!alerts) return;
      routeReview(r).catch((err) => logger.warn({ err: err.message }, 'review notice skipped'));
    },
  },
});
webhook = new WebhookDispatcher({
  pool, tables, intents, merchants, logger, allowPrivate: config.webhook.allowPrivate, requestLog,
  onGiveUp: (intent, err) => {
    if (alerts) merchantName(intent.merchant_id).then((name) => alerts.webhookFailed(intent, err, name));
  },
});

// Telegram: one platform bot in every merchant's ABA group (routes each message by chat id); it also sends the
// superadmin's fee report to their private chat at 09:00 every day
let collector = null;
const feeTelegram = new FeeTelegram({
  pool, tables, reports, api: botApi, botUsername: () => collector?.me?.username ?? null, tzOffsetMinutes: tz, logger, audit,
  fx: new FxRates({ url: config.fx.ratesUrl, logger }),
});
if (config.tg.botToken) {
  const problem = telegramBotConfigProblem(config.tg);
  if (problem) logger.warn(`Telegram bot disabled: ${problem}`);
  else collector = new TelegramBotCollector({ config, pipeline, merchants, logger, api: botApi, audit, privateLinks: feeTelegram });
} else {
  logger.warn('TG_BOT_TOKEN not set: no ABA notifications will be read');
}
// the System page: the bot's state and the queue, and the superadmin's buttons (reconnect, send now, drop, test a group)
const telegramPanel = new TelegramPanel({ collector, outbox, platformChatId: config.alerts.chatId || null });
const botInfo = () => (collector?.me ? { id: String(collector.me.id), username: collector.me.username } : null);

// Optional: a system Telegram account that creates a group per ABA account automatically
let groupCreator = null;
const creatorProblem = groupCreatorProblem(config.tg);
if (creatorProblem) logger.info(`automatic Telegram groups off (${creatorProblem}); merchants link groups with a pairing code`);
else groupCreator = new TelegramGroupCreator({ config, logger });

const app = buildApi({
  config, logger,
  pingDb: () => pool.query('SELECT 1'),
  users, merchants, apiKeys, intents, reports, audit, webhook, intentBell, groupCreator, telegramPanel, botInfo, requestLog, txAdmin,
  feeTelegram, shopAdmin,
});
await app.listen({ host: config.http.host, port: config.http.port });
intents.start();
webhook.start();
outbox?.start();
await audit.record({ action: 'system.start', details: { pid: process.pid, node: process.version } });

const superadmin = await users.superadmin().catch(() => null);
if (!superadmin) logger.warn('no superadmin yet: create one on the server with  npm run superadmin -- --email you@example.com');

// reads at once; getMe / the webhook check run alongside with retries, problems show on the System page
if (collector) collector.start();

// housekeeping: expired sessions, used API signatures, old idempotency records; once a day: request-log
// retention, change-log chain check and a checkpoint (chain end) posted to the platform Telegram chat
const maintenance = new Maintenance({
  audit, requestLog, alerts, requestLogDays: config.logs.requestLogDays, tzOffsetMinutes: tz, logger,
});
maintenance.tick();
const cleanup = setInterval(() => {
  users.cleanupSessions().catch((err) => logger.warn({ err: err.message }, 'session cleanup failed'));
  apiKeys.cleanup().catch((err) => logger.warn({ err: err.message }, 'api cleanup failed'));
  maintenance.tick();
}, 10 * 60_000);
// the superadmin's fee report: checked every minute, sent once a day from 09:00
const feeReport = setInterval(() => feeTelegram.tick().catch(() => {}), 60_000);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  clearInterval(cleanup);
  clearInterval(feeReport);
  await audit.record({ action: 'system.stop', details: { signal } });
  doorbell.close(); // answer pending long-polls right away
  intentBell.close();
  intents.stop();
  webhook.stop();
  await Promise.race([alerts?.flush(), sleep(3000)]); // queued in MariaDB: sent after the restart
  outbox?.stop();
  await collector?.stop();
  await groupCreator?.stop();
  await app.close();
  await pipeline.close(10_000); // flush anything still queued
  await requestLog.stop(); // last request-log rows
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
