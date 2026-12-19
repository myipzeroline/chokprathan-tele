// Whole platform wired like src/index.js, on throw-away tables in the MariaDB from .env (dropped by close()).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { config, tableNames } from '../../src/config.js';
import { createPool } from '../../src/db.js';
import { migrate } from '../../src/schema.js';
import { Repo } from '../../src/repo.js';
import { Doorbell } from '../../src/doorbell.js';
import { IngestPipeline } from '../../src/pipeline.js';
import { PaymentIntents } from '../../src/intents.js';
import { WebhookDispatcher } from '../../src/webhook.js';
import { createVault, apiSignature } from '../../src/security.js';
import { AuditLog } from '../../src/audit.js';
import { UserService } from '../../src/users.js';
import { MerchantService } from '../../src/merchants.js';
import { ApiKeyService } from '../../src/apikeys.js';
import { Reports } from '../../src/reports.js';
import { RequestLog } from '../../src/request-log.js';
import { TransactionAdmin } from '../../src/transactions.js';
import { ShopAdmin } from '../../src/shop-admin.js';
import { FeeTelegram } from '../../src/fee-telegram.js';
import { TelegramOutbox } from '../../src/tg-outbox.js';
import { TelegramPanel } from '../../src/tg-panel.js';
import { paidMessage } from '../../src/alerts.js';
import { buildApi } from '../../src/api.js';
import { crc16 } from '../../src/khqr.js';

// BOU BIBI's printed USD KHQR (real), and look-alikes for other test accounts
export const SHOP_QR_USD = '00020101021130510016abaakhppxxx@abaa01151251011071351770208ABA Bank5204581453038405802KH5908BOU BIBI'
  + '6010PHNOM PENH624268380010PAYWAY@ABA010714919800209031985503630428FB';

/** Same QR with another 15-digit ABA merchant id and shop name (valid CRC). */
export function makeKhqr(id15, name) {
  let body = SHOP_QR_USD.slice(0, SHOP_QR_USD.lastIndexOf('6304'))
    .replace('0115125101107135177', `0115${id15}`)
    .replace('5908BOU BIBI', `59${String(name.length).padStart(2, '0')}${name}`);
  body += '6304';
  return body + crc16(body);
}

export const abaText = ({ amount, trx, shop = 'BOU BIBI', currency = 'USD' }) =>
  `${currency === 'KHR' ? '៛' : '$'}${amount} paid by TEST PAYER (*999) on Dec 01, 09:00 AM via ABA PAY at ${shop}. Trx. ID: ${trx}, APV: 1.`;

let trxSeq = 0;
const RUN = String(Date.now()).slice(-8);
export const newTrx = () => `${RUN}${String(++trxSeq).padStart(5, '0')}`;

// Woori Bank: a QR laid out like Woori's "My QR", with test values (KHR account 11112222, USD account 11113333 in tag 62.07)
export const WOORI_QR = '00020101021129390016wbkhkhppxxx@wbkh0108111122220203WBC5204599953031165802KH5909TEST SHOP6010Phnom Penh62120708111133336304E122';

/** A static individual KHQR (tag 29) laid out like Woori's, with a valid CRC: khqr29({...TEST SHOP}) === WOORI_QR. */
export function khqr29({ bakong, account, name, usd = null, acquirer = 'WBC', city = 'Phnom Penh' }) {
  const tlv = (tag, value) => `${tag}${String(value.length).padStart(2, '0')}${value}`;
  const body = tlv('00', '01') + tlv('01', '11') + tlv('29', tlv('00', bakong) + tlv('01', account) + tlv('02', acquirer))
    + tlv('52', '5999') + tlv('53', '116') + tlv('58', 'KH') + tlv('59', name) + tlv('60', city)
    + (usd ? tlv('62', tlv('07', usd)) : '') + '6304';
  return body + crc16(body);
}

let ftSeq = 0;
/** A Woori reference (FT + 10 digits), unique in this run. */
export const newFtRef = () => `FT${RUN.slice(-4)}${String(++ftSeq).padStart(6, '0')}`;

/** A Woori WON Alert in the live format (the printed time does not matter: matching uses the arrival time). */
export const wooriText = ({ amount, ref, currency = 'USD', to = 'TEST SHOP' }) =>
  `${currency} ${amount} is paid via QR Scan by /TEST PAYER/Wing Bank (Cambodia) Plc to ${to} on 07-Dec-2026 at 20:26:23/${ref}`;

export async function startPlatform(prefix, { fetchImpl, intentSettings = {} } = {}) {
  const tables = tableNames(prefix);
  const pool = createPool({ ...config.db, poolSize: 8 });
  await migrate(pool, tables);
  const logger = pino({ level: 'silent' });
  const vault = createVault(crypto.randomBytes(32).toString('base64'));
  const tz = config.db.tzOffsetMinutes;
  const testConfig = {
    ...config,
    security: { ...config.security, cookieSecure: false },
    http: { ...config.http, publicBaseUrl: 'http://pay.test', trustProxy: 'loopback,uniquelocal,cloudflare' },
  };
  const audit = new AuditLog({ pool, tables, logger, tzOffsetMinutes: tz });
  const backupDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zzbackups-')), 'backups');
  const users = new UserService({ pool, tables, vault, settings: testConfig.security, tzOffsetMinutes: tz, logger, audit });
  const merchants = new MerchantService({ pool, tables, vault, tzOffsetMinutes: tz, logger, audit, users });
  const shopAdmin = new ShopAdmin({ pool, tables, audit, merchants, backupDir, logger, sweepMs: null });
  const apiKeys = new ApiKeyService({ pool, tables, vault, settings: testConfig.security, tzOffsetMinutes: tz, logger, audit });
  const reports = new Reports({ pool, tables, tzOffsetMinutes: tz });
  const requestLog = new RequestLog({ pool, tables, logger, tzOffsetMinutes: tz, flushMs: 20 });
  requestLog.start();
  const txAdmin = new TransactionAdmin({ pool, tables, tzOffsetMinutes: tz, logger });
  const repo = new Repo(pool, { tables, tzOffsetMinutes: tz });
  const txBell = new Doorbell();
  const intentBell = new Doorbell();
  const pipeline = new IngestPipeline({ repo, doorbell: txBell, logger, tzOffsetMinutes: config.aba.tzOffsetMinutes });
  const paid = [];
  const reviews = [];
  let webhook = null;
  const intents = new PaymentIntents({
    pool, tables, logger, tzOffsetMinutes: tz,
    settings: { ...config.intents, slots: 10, direction: 'down', graceSec: 180, reviewAfterSec: 0, maxPendingPerCustomer: 3, ...intentSettings },
    publicBaseUrl: 'http://pay.test',
    bell: intentBell,
    txBell,
    hooks: {
      onPaid: (intent, tx) => {
        paid.push({ intent, tx });
        webhook?.kick();
      },
      onReview: (r) => reviews.push(r),
    },
  });
  webhook = new WebhookDispatcher({ pool, tables, intents, merchants, logger, fetchImpl, concurrency: 4, requestLog });
  // the superadmin's Telegram fee report, with a fake Bot API that keeps what it was asked to send
  const tgSent = [];
  const tgApi = {
    fail: null,
    async call(method, params) {
      if (tgApi.fail) throw Object.assign(new Error(`${method}: ${tgApi.fail}`), { code: 403 });
      tgSent.push({ method, params });
      if (method === 'getChatMember') return { status: 'administrator' };
      return { message_id: tgSent.length };
    },
  };
  // the platform bot on the System page: a stand-in for TelegramBotCollector that is reading fine, and the real
  // outbox on this run's tables (not started: tests send with runOnce)
  const since = new Date().toISOString();
  const bot = {
    me: { id: 4242, username: 'test_bot' },
    reconnects: 0,
    state: {
      bot: 'test_bot', polling: true, phase: 'poll', phaseSince: since, startedAt: since, lastPollOkAt: since, received: 0, unrouted: 0,
      ignoredUntrusted: 0, lastUpdateAt: null, consecutiveErrors: 0, lastError: null, lastErrorAt: null, fatal: null,
    },
    status() {
      return { ...this.state, lastPollOkAt: new Date().toISOString() };
    },
    recentErrors: () => [],
    reconnect() {
      this.reconnects++;
      return this.status();
    },
  };
  const outbox = new TelegramOutbox({ pool, tables, api: tgApi, logger, render: { paid: paidMessage }, settings: { chatGapMs: 0 }, tzOffsetMinutes: tz });
  const telegramPanel = new TelegramPanel({ collector: bot, outbox, platformChatId: '-1009999' });
  const feeTelegram = new FeeTelegram({ pool, tables, reports, api: tgApi, botUsername: () => 'fee_test_bot', tzOffsetMinutes: tz, logger, audit });
  const app = buildApi({
    config: testConfig, logger, pingDb: () => pool.query('SELECT 1'),
    users, merchants, apiKeys, intents, reports, audit, webhook, intentBell, requestLog, txAdmin, feeTelegram, shopAdmin,
    groupCreator: null, telegramPanel, botInfo: () => ({ id: '1', username: 'test_bot' }),
  });
  await app.ready();

  const p = {
    tables, pool, app, users, merchants, apiKeys, intents, pipeline, webhook, reports, audit, vault, paid, reviews, txBell, intentBell, requestLog, txAdmin,
    feeTelegram, tgApi, tgSent, outbox, bot, telegramPanel, shopAdmin, backupDir,
    superadmin: null,
    chatSeq: 0,

    async ensureSuperadmin() {
      p.superadmin ??= await users.createSuperadmin({ email: 'root@example.com', name: 'Root', password: 'Root-password-123' });
      return p.superadmin;
    },

    /** Merchant (generated code) + owner owner@<tag>.test (temporary password returned). */
    async merchant(name, tag) {
      const actor = await p.ensureSuperadmin();
      const r = await merchants.create({ name, owner: { email: `owner@${tag}.test`, name: `${name} owner` } }, actor);
      return { ...r.merchant, ownerUser: r.owner.user, ownerTemp: r.owner.temporaryPassword };
    },

    /** ABA account linked to its own Telegram group (pairing code flow) and connected. */
    async account(merchantId, khqr, { label = 'Main', connect = true } = {}) {
      const actor = await p.ensureSuperadmin();
      const a = await merchants.createAccount(merchantId, { label, khqr }, actor);
      const chatId = `-100${String(Date.now()).slice(-6)}${String(++p.chatSeq).padStart(3, '0')}`;
      const { code } = await merchants.createPairingCode(a.id, merchantId, actor);
      await merchants.pairChat(code, { chatId, title: `${label} group` });
      if (connect) await merchants.markAbaConnected(chatId);
      return { ...(await merchants.accountRow(a.id, merchantId)), chatId };
    },

    async key(merchantId, opts = {}) {
      const actor = await p.ensureSuperadmin();
      const r = await apiKeys.create(merchantId, { name: 'test', ...opts }, actor);
      return { id: r.key.id, keyId: r.key.key_id, secret: r.secret };
    },

    /** What the Telegram bot does with a bank's message in a group (ABA by default; bank 'WOORI' sends a Woori alert). */
    async notify(chatId, { amount, trx = null, shop = 'BOU BIBI', currency = 'USD', receivedAt = new Date(), bank = 'ABA', to = 'TEST SHOP' }) {
      const link = await merchants.resolveChat(chatId);
      const ref = trx ?? (bank === 'WOORI' ? newFtRef() : newTrx());
      const text = bank === 'WOORI' ? wooriText({ amount, ref, currency, to }) : abaText({ amount, trx: ref, shop, currency });
      const r = await pipeline.submit({
        text, receivedAt, source: 'telegram_bot', tgChatId: String(chatId),
        tgMessageId: Number(ref.replace(/\D/g, '').slice(-9)), merchantId: link?.merchantId ?? null, accountId: link?.accountId ?? null,
        expectedName: link?.khqrName ?? null, bank, expectedBank: link?.bank ?? null, expectedAccounts: link?.accountNumbers ?? null,
      });
      return { ...r, trx: ref };
    },

    /** Signed merchant API call. */
    call(key, method, url, body, { headers = {}, timestamp = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(12).toString('base64url'), remoteAddress } = {}) {
      const raw = body === undefined ? '' : JSON.stringify(body);
      const signature = apiSignature(key.secret, { timestamp, nonce, method, path: url, body: raw });
      return app.inject({
        method, url, remoteAddress,
        headers: {
          'x-api-key': key.keyId, 'x-timestamp': String(timestamp), 'x-nonce': nonce, 'x-signature': signature,
          ...(raw && { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(raw && { payload: raw }),
      });
    },

    /** Console session for a user: signs in, changes a temporary password, passes 2FA. */
    async session(email, password, { totpCode = null, remoteAddress = '127.0.0.1', newPassword = null } = {}) {
      const res = await app.inject({ method: 'POST', url: '/admin/api/login', remoteAddress, payload: { email, password } });
      if (res.statusCode !== 200) throw new Error(`login failed: ${res.body}`);
      const cookie = res.headers['set-cookie'].split(';')[0];
      const s = { cookie, csrf: null };
      if (res.json().mfa_required) {
        const r = await app.inject({ method: 'POST', url: '/admin/api/login/totp', remoteAddress, headers: { cookie }, payload: { code: totpCode } });
        if (r.statusCode !== 200) throw new Error(`totp failed: ${r.body}`);
      }
      const me = await app.inject({ method: 'GET', url: '/admin/api/me', headers: { cookie } });
      s.csrf = me.json().csrf;
      s.user = me.json().user;
      if (newPassword) {
        const r = await app.inject({ method: 'POST', url: '/admin/api/me/password', headers: { cookie, 'x-csrf-token': s.csrf }, payload: { current: password, next: newPassword } });
        if (r.statusCode !== 200) throw new Error(`password change failed: ${r.body}`);
      }
      s.get = (url, opts = {}) => app.inject({ method: 'GET', url: `/admin/api${url}`, headers: { cookie, ...opts.headers }, remoteAddress });
      s.send = (method, url, payload = {}, opts = {}) => app.inject({
        method, url: `/admin/api${url}`, remoteAddress, payload,
        headers: { cookie, 'x-csrf-token': s.csrf, ...opts.headers },
      });
      return s;
    },

    async close() {
      intents.stop();
      webhook.stop();
      txBell.close();
      intentBell.close();
      await app.close();
      await pipeline.close(5000);
      await requestLog.stop();
      await pool.query(`DROP TABLE IF EXISTS ${Object.values(tables).join(', ')}`);
      await pool.end();
      fs.rmSync(path.dirname(backupDir), { recursive: true, force: true });
    },
  };
  return p;
}

export const later = (ms) => new Promise((r) => setTimeout(r, ms));
