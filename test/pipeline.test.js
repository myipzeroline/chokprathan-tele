import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { IngestPipeline } from '../src/pipeline.js';
import { Doorbell } from '../src/doorbell.js';

const silent = pino({ level: 'silent' });
const msg = (trx, amount = '1.00') =>
  `$${amount} paid by TEST USER (*001) on Nov 30, 05:02 PM via ABA PAY at TEST SHOP. Trx. ID: ${trx}, APV: 123456.`;

/** In-memory stand-in for Repo.writeBatch with a little latency, optional failures. */
function fakeRepo({ failTimes = 0, existing = [] } = {}) {
  const stored = new Set(existing);
  const storedUnparsed = new Set();
  let nextId = 1;
  let fails = failTimes;
  const calls = [];
  const rows = { tx: [], unparsed: [] }; // every row it was given, in order
  return {
    calls,
    stored,
    rows,
    async writeBatch(txRows, unparsedRows) {
      calls.push({ tx: txRows.length, unparsed: unparsedRows.length });
      rows.tx.push(...txRows);
      rows.unparsed.push(...unparsedRows);
      await new Promise((r) => setTimeout(r, 5));
      if (fails > 0) {
        fails--;
        throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
      }
      const insertedTx = [];
      for (const r of txRows) {
        if (!stored.has(r.trxId)) {
          stored.add(r.trxId);
          insertedTx.push({ id: nextId++, trx_id: r.trxId });
        }
      }
      const insertedUnparsed = [];
      for (const r of unparsedRows) {
        if (!storedUnparsed.has(r.sourceKey)) {
          storedUnparsed.add(r.sourceKey);
          insertedUnparsed.push({ source_key: r.sourceKey });
        }
      }
      return { insertedTx, insertedUnparsed };
    },
  };
}

const setup = (repoOpts) => {
  const repo = fakeRepo(repoOpts);
  const doorbell = new Doorbell();
  let rings = 0;
  doorbell.ring = () => { rings++; };
  const unparsed = [];
  const pipeline = new IngestPipeline({ repo, doorbell, logger: silent, onUnparsed: (m) => unparsed.push(m) });
  return { repo, pipeline, rings: () => rings, unparsed };
};

test('burst of 1000 messages is written in a handful of round-trips (group commit)', async () => {
  const { repo, pipeline, rings } = setup();
  const results = await Promise.all(
    Array.from({ length: 1000 }, (_, i) => pipeline.submit({ text: msg(1000 + i), source: 'test' })),
  );
  assert.equal(results.filter((r) => r.status === 'inserted').length, 1000);
  assert.equal(repo.stored.size, 1000);
  assert.ok(repo.calls.length <= 3, `expected <= 3 DB round-trips, got ${repo.calls.length}`);
  assert.ok(rings() >= 1);
  assert.equal(pipeline.stats.inserted, 1000);
});

test('same notification arriving many times at once is written once', async () => {
  const { repo, pipeline } = setup();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => pipeline.submit({ text: msg(42), source: 'test' })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), ['duplicate', 'duplicate', 'duplicate', 'duplicate', 'inserted']);
  assert.equal(repo.calls.reduce((n, c) => n + c.tx, 0), 1);
});

test('a later repeat is answered from memory without touching the DB', async () => {
  const { repo, pipeline } = setup();
  await pipeline.submit({ text: msg(7), source: 'test' });
  const before = repo.calls.length;
  const again = await pipeline.submit({ text: `  ${msg(7)}\n`, source: 'other-source' });
  assert.equal(again.status, 'duplicate');
  assert.equal(repo.calls.length, before);
});

test('row that already exists in MariaDB (e.g. after a restart) is reported as duplicate, no ring', async () => {
  const { pipeline, rings } = setup({ existing: ['99'] });
  const r = await pipeline.submit({ text: msg(99), source: 'test' });
  assert.equal(r.status, 'duplicate');
  assert.equal(rings(), 0);
});

test('DB failures are retried and nothing is lost', async () => {
  const { repo, pipeline } = setup({ failTimes: 2 });
  const r = await pipeline.submit({ text: msg(5), source: 'test' });
  assert.equal(r.status, 'inserted');
  assert.equal(pipeline.stats.writeErrors, 2);
  assert.ok(repo.stored.has('5'));
});

test('non-payment text goes to the unparsed table, once', async () => {
  const { pipeline } = setup();
  const a = await pipeline.submit({ text: 'Welcome to ABA notifications', source: 'telegram', tgChatId: '-100', tgMessageId: 1 });
  const b = await pipeline.submit({ text: 'Welcome to ABA notifications', source: 'telegram', tgChatId: '-100', tgMessageId: 1 });
  assert.equal(a.status, 'unparsed');
  assert.equal(b.status, 'duplicate');
});

test('close() flushes what is queued, then refuses new work', async () => {
  const { repo, pipeline } = setup();
  const pending = [1, 2, 3].map((i) => pipeline.submit({ text: msg(500 + i), source: 'test' }));
  await pipeline.close(2000);
  assert.deepEqual((await Promise.all(pending)).map((r) => r.status), ['inserted', 'inserted', 'inserted']);
  assert.equal(repo.stored.size, 3);
  await assert.rejects(pipeline.submit({ text: msg(600), source: 'test' }), /shutting down/);
});

// ---------- Woori Bank ----------

const WOORI = 'USD 0.10 is paid via QR Scan by /SOK DARA/Wing Bank (Cambodia) Plc to TEST SHOP on 07-Dec-2026 at 20:26:23/FT26341AA001';
const WOORI_INTO = 'Received fund into account 22833545 KHR 15,000 from QR payment paid by 50620069/ Thorn Sovanekdoungchanpisey/ '
  + 'AMK Microfinance Institution Plc to MBQ2 Merchant2 on 13-Sep-2022 at 09:13:00/ FT22213Y9V24';
const WOORI_SHOP = { bank: 'WOORI', expectedBank: 'WOORI', expectedName: 'TEST SHOP', expectedAccounts: ['11112222', '11113333'] };

test('a Woori message is read by the Woori parser and keeps its bank', async () => {
  const { repo, pipeline } = setup();
  const r = await pipeline.submit({ text: WOORI, source: 'telegram_bot', ...WOORI_SHOP });
  assert.equal(r.status, 'inserted');
  assert.equal(r.reviewFlag, null);
  assert.equal(r.trxId, 'FT26341AA001');
  assert.equal(repo.rows.tx.at(-1).bank, 'WOORI');
  assert.equal(Object.hasOwn(repo.rows.tx.at(-1), 'receiverAccount'), false, 'not a stored column');
});

test('flags: another bank, another receiving account, another name; the bank comes first', async () => {
  const { pipeline } = setup();
  const flag = async (text, opts) => (await pipeline.submit({ text, source: 'telegram_bot', ...opts })).reviewFlag;
  assert.equal(await flag(WOORI, { ...WOORI_SHOP, expectedBank: 'ABA' }), 'bank_mismatch');
  assert.equal(await flag(WOORI_INTO, { ...WOORI_SHOP, expectedName: 'MBQ2 Merchant2' }), 'account_mismatch');
  assert.equal(await flag(WOORI.replace('FT26341AA001', 'FT26341AA002'), { ...WOORI_SHOP, expectedName: 'OTHER SHOP' }), 'merchant_mismatch');
  assert.equal(await flag(WOORI.replace('FT26341AA001', 'FT26341AA003'), { ...WOORI_SHOP, expectedBank: 'ABA', expectedName: 'OTHER SHOP' }), 'bank_mismatch');
});

test('Woori notices and money out are dropped; unknown Woori text is unparsed with its bank', async () => {
  const { repo, pipeline, unparsed } = setup();
  const greeting = 'Hello! This is Woori WON Bot by Woori Bank. Below is your Telegram Group ID. Your Telegram Group ID: -608609781';
  assert.deepEqual(await pipeline.submit({ text: greeting, source: 'telegram_bot', bank: 'WOORI', tgChatId: '-1', tgMessageId: 1 }),
    { status: 'ignored', reason: 'notice' });
  const out = 'Payment USD 8.00 from account 22833537 to Bakong I / Woori Bank (Cambodia) Plc. on 13-Sep-2022 at 01:28:59 / FT22213YKQSC';
  assert.deepEqual(await pipeline.submit({ text: out, source: 'telegram_bot', bank: 'WOORI', tgChatId: '-1', tgMessageId: 2 }),
    { status: 'ignored', reason: 'outgoing' });
  const qrOut = 'QR Fund Transfer USD 5.00 from account 11113333 to SOK DARA / ABA Bank on 08-Dec-2026 at 14:22:10 / FT26342AB34D';
  assert.deepEqual(await pipeline.submit({ text: qrOut, source: 'telegram_bot', bank: 'WOORI', tgChatId: '-1', tgMessageId: 4 }),
    { status: 'ignored', reason: 'outgoing' });
  assert.equal(repo.calls.length, 0, 'nothing written');
  const odd = 'Member sent 22833537/ Merchant Testing/TrueMoney Cambodia on 12-Sep-2022 at 18:40:31/FT22213H2KSC';
  const r = await pipeline.submit({ text: odd, source: 'telegram_bot', bank: 'WOORI', tgChatId: '-1', tgMessageId: 3 });
  assert.deepEqual(r, { status: 'unparsed', reason: 'not_a_payment' });
  assert.equal(repo.rows.unparsed.at(-1).bank, 'WOORI');
  assert.equal(unparsed.at(-1).bank, 'WOORI');
});

test('ABA stays the default bank', async () => {
  const { repo, pipeline, unparsed } = setup();
  await pipeline.submit({ text: msg(7001), source: 'test' });
  assert.equal(repo.rows.tx.at(-1).bank, 'ABA');
  await pipeline.submit({ text: 'Welcome to ABA notifications', source: 'telegram', tgChatId: '-100', tgMessageId: 9 });
  assert.equal(repo.rows.unparsed.at(-1).bank, 'ABA');
  assert.equal(unparsed.at(-1).bank, 'ABA');
});

// ---------- review fixes: what cannot be the shop's money coming in ----------

test('a Woori payment that names neither the receiver nor the receiving account is never matched automatically', async () => {
  const { pipeline } = setup();
  const transfer = 'Received fund KHR 20,500 from WBC transfer sent by 22834304 / VEANG CHAN on 14-Sep-2022 at 10:14:35 / FT22213SSQ6Q';
  assert.equal((await pipeline.submit({ text: transfer, source: 'telegram_bot', ...WOORI_SHOP })).reviewFlag, 'receiver_unknown');
  // in a group not linked yet it is unrouted anyway (no account, never matched)
  const unlinked = await pipeline.submit({ text: transfer.replace('FT22213SSQ6Q', 'FT22213SSQ7Q'), source: 'telegram_bot', bank: 'WOORI' });
  assert.equal(unlinked.reviewFlag, null);
});

test('money paid BY one of the account\'s own numbers is money going out: dropped and logged', async () => {
  const lines = [];
  const logger = { info: (o, m) => lines.push(['info', o, m]), warn: (o, m) => lines.push(['warn', o, m]), error: () => {} };
  const repo = fakeRepo();
  const pipeline = new IngestPipeline({ repo, doorbell: new Doorbell(), logger });
  const own = 'USD 5.00 is paid via QR Scan by 11113333/TEST SHOP/Woori Bank (Cambodia) Plc to TEST SHOP on 08-Dec-2026 at 09:00:00/FT26342OWN01';
  assert.deepEqual(await pipeline.submit({ text: own, source: 'telegram_bot', tgChatId: '-1', tgMessageId: 7, ...WOORI_SHOP }),
    { status: 'ignored', reason: 'own_account' });
  const out = 'Payment USD 8.00 from account 22833537 to Bakong I / Woori Bank (Cambodia) Plc. on 13-Sep-2022 at 01:28:59 / FT22213YKQSC';
  await pipeline.submit({ text: out, source: 'telegram_bot', tgChatId: '-1', tgMessageId: 8, bank: 'WOORI' });
  assert.equal(repo.calls.length, 0, 'nothing stored');
  const dropped = lines.filter(([, o]) => o?.reason).map(([, o]) => [o.reason, o.bank, o.tgChatId]);
  assert.deepEqual(dropped, [['own_account', 'WOORI', '-1'], ['outgoing', 'WOORI', '-1']]);
});
