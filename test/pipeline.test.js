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
  return {
    calls,
    stored,
    async writeBatch(txRows, unparsedRows) {
      calls.push({ tx: txRows.length, unparsed: unparsedRows.length });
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
  const pipeline = new IngestPipeline({ repo, doorbell, logger: silent });
  return { repo, pipeline, rings: () => rings };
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
