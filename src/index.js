import pino from 'pino';
import { config, tableNames } from './config.js';
import { createPool } from './db.js';
import { migrate } from './schema.js';
import { Repo } from './repo.js';
import { Doorbell } from './doorbell.js';
import { IngestPipeline } from './pipeline.js';
import { buildApi } from './api.js';
import { TelegramCollector, telegramConfigProblem } from './telegram.js';
import { TelegramBotCollector, TelegramBotApi, telegramBotConfigProblem } from './telegram-bot.js';
import { PaymentIntents } from './intents.js';
import { WebhookDispatcher } from './webhook.js';
import { TelegramAlerts } from './alerts.js';

const logger = pino({ level: config.logLevel });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GramJS occasionally rejects promises from its internal update loop (e.g. "TIMEOUT") and reconnects
// by itself; log those instead of letting Node kill the whole service.
process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled promise rejection'));

const fatal = (msg) => {
  logger.fatal(msg);
  process.exit(1);
};
if (!config.http.apiToken) fatal('API_TOKEN is not set in .env');
if (config.webhook.url && config.webhook.secret.length < 16) fatal('WEBHOOK_SECRET (16+ chars) is required when WEBHOOK_URL is set');

// Staff alerts in Telegram (optional): paid orders, payments that need review, unreadable ABA messages
const alerts = config.tg.botToken && config.alerts.chatId
  ? new TelegramAlerts({ api: new TelegramBotApi(config.tg.botToken), chatId: config.alerts.chatId, logger })
  : null;

const tables = tableNames();
const pool = createPool(config.db);
const repo = new Repo(pool, { tables, tzOffsetMinutes: config.db.tzOffsetMinutes });
const doorbell = new Doorbell();
const pipeline = new IngestPipeline({
  repo, doorbell, logger, tzOffsetMinutes: config.aba.tzOffsetMinutes, onUnparsed: (m) => alerts?.unparsed(m),
});

for (let attempt = 1; ; attempt++) {
  try {
    await migrate(pool, tables); // CREATE TABLE IF NOT EXISTS: safe on every start
    break;
  } catch (err) {
    logger.error({ err, attempt }, 'database not reachable, retrying in 5s');
    await sleep(5000);
  }
}

// Payment requests (unique amount + one-time KHQR) -> automatic matching, webhook, alerts
const intentBell = new Doorbell();
let webhook = null;
let intents = null;
if (config.intents.khqrTemplate) {
  try {
    intents = new PaymentIntents({
      pool, tables, logger,
      tzOffsetMinutes: config.db.tzOffsetMinutes,
      template: config.intents.khqrTemplate,
      settings: { ...config.intents, webhook: Boolean(config.webhook.url) },
      publicBaseUrl: config.http.publicBaseUrl,
      bell: intentBell,
      txBell: doorbell,
      hooks: {
        onPaid: (intent, tx) => {
          webhook?.kick();
          if (config.alerts.onPaid) alerts?.paid(intent, tx);
        },
        onReview: (r) => alerts?.review(r),
      },
    });
  } catch (err) {
    fatal(`KHQR_TEMPLATE is not usable: ${err.message}`);
  }
  if (config.webhook.url) {
    webhook = new WebhookDispatcher({
      pool, tables, intents, logger, url: config.webhook.url, secret: config.webhook.secret,
      onGiveUp: (intent, err) => alerts?.webhookFailed(intent, err),
    });
  }
} else {
  logger.warn('KHQR_TEMPLATE not set: payment requests (/api/payment-intents, /pay) are disabled');
}

// Telegram sources: bot mode (recommended) and/or user mode. Running both is safe: duplicates are ignored.
const collectors = [];
if (config.tg.botToken) {
  const problem = telegramBotConfigProblem(config.tg);
  if (problem) logger.warn(`Telegram bot mode disabled: ${problem}`);
  else collectors.push(new TelegramBotCollector({ config, pipeline, logger }));
}
if (config.tg.apiId || config.tg.apiHash) {
  const problem = telegramConfigProblem(config.tg);
  if (problem) logger.warn(`Telegram user mode disabled: ${problem}`);
  else collectors.push(new TelegramCollector({ config, pipeline, repo, logger }));
}
if (!collectors.length) {
  logger.warn('No Telegram source running: set TG_BOT_TOKEN (recommended) or TG_API_ID/TG_API_HASH. POST /api/ingest still works.');
}
const telegramStatus = () =>
  (collectors.length ? Object.fromEntries(collectors.map((c) => [c.name, c.status()])) : { enabled: false });

const app = buildApi({ config, repo, pipeline, doorbell, telegramStatus, intents, intentBell, logger });
await app.listen({ host: config.http.host, port: config.http.port });
intents?.start();
webhook?.start();

async function startCollector(collector, attempt = 1) {
  try {
    await collector.start();
  } catch (err) {
    logger.error({ err, mode: collector.name, attempt }, 'Telegram collector failed to start');
    collector.state.lastError = `${new Date().toISOString()} start failed: ${err.message}`;
    const needsHuman = err.fatal || err.code === 401
      || /not logged in|AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/i.test(err.message ?? '');
    if (!needsHuman) setTimeout(() => startCollector(collector, attempt + 1), Math.min(60_000, 5000 * attempt));
  }
}
for (const collector of collectors) startCollector(collector);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  doorbell.close(); // answer pending long-polls right away
  intentBell.close();
  intents?.stop();
  webhook?.stop();
  await Promise.race([alerts?.flush(), sleep(3000)]);
  await Promise.all(collectors.map((c) => c.stop()));
  await app.close();
  await pipeline.close(10_000); // flush anything still queued
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
