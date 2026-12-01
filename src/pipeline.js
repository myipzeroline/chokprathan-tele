import crypto from 'node:crypto';
import { parseAbaMessage } from './parser.js';

/** Insertion-ordered set with a size cap (oldest keys are evicted first). */
class LruSet {
  #map = new Map();
  constructor(max) {
    this.max = max;
  }
  has(key) {
    return this.#map.has(key);
  }
  add(key) {
    this.#map.delete(key);
    this.#map.set(key, true);
    if (this.#map.size > this.max) this.#map.delete(this.#map.keys().next().value);
  }
}

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const nameKey = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * parse -> de-duplicate -> group-commit into MariaDB -> ring the doorbell.
 *
 * Duplicate protection, cheapest first:
 *   1. `seen`     : keys already stored (LRU, no DB round-trip)
 *   2. `inflight` : same key submitted again while its first write is still running
 *   3. UNIQUE KEY + INSERT IGNORE in MariaDB (authoritative; survives restarts / several sources)
 *
 * Bursts: a single writer drains the queue; whatever arrives while a write is in flight is
 * written together in the next round-trip (group commit). No timer, so an idle system writes at once.
 */
export class IngestPipeline {
  #queue = [];
  #inflight = new Map();
  #seen;
  #running = false;
  #closed = false;
  #aborted = false;
  #wakeSleep = null;

  constructor({ repo, doorbell, logger, tzOffsetMinutes = 420, maxBatch = 500, seenMax = 50_000, onUnparsed = () => {} }) {
    this.onUnparsed = onUnparsed;
    this.repo = repo;
    this.doorbell = doorbell;
    this.log = logger;
    this.tz = tzOffsetMinutes;
    this.maxBatch = maxBatch;
    this.#seen = new LruSet(seenMax);
    this.stats = {
      received: 0, inserted: 0, duplicates: 0, unparsed: 0,
      batches: 0, largestBatch: 0, writeErrors: 0, lastInsertAt: null,
    };
  }

  get queueLength() {
    return this.#queue.length;
  }

  /**
   * Resolves only after the message is durably stored (or recognised as a duplicate).
   * @param {{text: string, receivedAt?: Date, source: string, tgChatId?: string|null, tgMessageId?: number|null,
   *   merchantId?: number|null, accountId?: number|null, expectedName?: string|null}} msg
   *   expectedName: the merchant name in the account's KHQR. A notification printed for another merchant name
   *   is stored but flagged, so it can never be matched to this account's orders by mistake.
   */
  submit({ text, receivedAt = new Date(), source, tgChatId = null, tgMessageId = null, merchantId = null, accountId = null, expectedName = null }) {
    this.stats.received++;
    const rawText = String(text ?? '').trim();
    if (!rawText) return Promise.resolve({ status: 'ignored', reason: 'empty' });
    if (this.#closed) return Promise.reject(new Error('pipeline is shutting down'));

    const parsed = parseAbaMessage(rawText, { receivedAt, tzOffsetMinutes: this.tz });
    let item;
    if (parsed.ok) {
      const reviewFlag = expectedName && parsed.tx.merchant && nameKey(parsed.tx.merchant) !== nameKey(expectedName)
        ? 'merchant_mismatch' : null;
      item = {
        kind: 'tx',
        key: `t:${parsed.tx.trxId}`,
        row: { ...parsed.tx, receivedAt, source, tgChatId, tgMessageId, rawText, merchantId, accountId, reviewFlag },
      };
    } else {
      const sourceKey = tgChatId != null ? `tg:${tgChatId}:${tgMessageId}` : `${source}:${sha1(rawText)}`;
      item = {
        kind: 'unparsed',
        key: `u:${sourceKey}`,
        reason: parsed.reason,
        row: { source, sourceKey, tgChatId, tgMessageId, rawText, receivedAt, merchantId, accountId },
      };
    }

    if (this.#seen.has(item.key)) return Promise.resolve(this.#duplicate(item));
    const pending = this.#inflight.get(item.key);
    if (pending) return pending.then(() => this.#duplicate(item));

    const promise = new Promise((resolve, reject) => {
      item.resolve = resolve;
      item.reject = reject;
    });
    this.#inflight.set(item.key, promise);
    this.#queue.push(item);
    if (!this.#running) this.#run();
    return promise;
  }

  #duplicate(item) {
    this.stats.duplicates++;
    return { status: 'duplicate', kind: item.kind, trxId: item.row.trxId ?? null };
  }

  async #run() {
    this.#running = true;
    try {
      while (this.#queue.length) {
        const batch = this.#queue.splice(0, this.maxBatch);
        const result = await this.#writeWithRetry(batch);
        if (result) this.#settle(batch, result);
        else this.#fail(batch);
      }
    } finally {
      this.#running = false;
    }
  }

  async #writeWithRetry(batch) {
    const txRows = batch.filter((i) => i.kind === 'tx').map((i) => i.row);
    const unparsedRows = batch.filter((i) => i.kind === 'unparsed').map((i) => i.row);
    for (let attempt = 1, delay = 200; ; attempt++, delay = Math.min(delay * 2, 5000)) {
      try {
        return await this.repo.writeBatch(txRows, unparsedRows);
      } catch (err) {
        this.stats.writeErrors++;
        this.log.error({ err, attempt, batch: batch.length }, 'DB write failed, retrying (messages are kept in memory)');
        if (this.#aborted) return null;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, delay);
          this.#wakeSleep = () => { clearTimeout(timer); resolve(); };
        });
        if (this.#aborted) return null;
      }
    }
  }

  #settle(batch, { insertedTx, insertedUnparsed }) {
    const newIds = new Map(insertedTx.map((r) => [r.trx_id, r.id]));
    const newUnparsed = new Set(insertedUnparsed.map((r) => r.source_key));
    let fresh = 0;
    for (const item of batch) {
      let result;
      if (item.kind === 'tx' && newIds.has(item.row.trxId)) {
        fresh++;
        const { trxId, amount, currency, payerName, source, merchantId, accountId, reviewFlag } = item.row;
        result = { status: 'inserted', id: newIds.get(trxId), trxId, merchantId, accountId, reviewFlag };
        this.log.info({ id: result.id, trxId, amount, currency, payer: payerName, source, merchantId, accountId, reviewFlag }, 'new transaction');
      } else if (item.kind === 'unparsed' && newUnparsed.has(item.row.sourceKey)) {
        this.stats.unparsed++;
        result = { status: 'unparsed', reason: item.reason };
        this.log.warn({ reason: item.reason, source: item.row.source, text: item.row.rawText.slice(0, 300) },
          'message not recognised as an ABA payment; stored in aba_unparsed');
        try {
          this.onUnparsed({ reason: item.reason, source: item.row.source, text: item.row.rawText });
        } catch (err) {
          this.log.error({ err }, 'onUnparsed hook failed');
        }
      } else {
        result = this.#duplicate(item);
      }
      this.#seen.add(item.key);
      this.#inflight.delete(item.key);
      item.resolve(result);
    }
    this.stats.batches++;
    this.stats.largestBatch = Math.max(this.stats.largestBatch, batch.length);
    if (fresh) {
      this.stats.inserted += fresh;
      this.stats.lastInsertAt = new Date().toISOString();
      this.doorbell.ring();
    }
  }

  #fail(items) {
    for (const item of items) {
      this.#inflight.delete(item.key);
      item.reject(new Error('shutting down before the message was stored'));
    }
  }

  /** Stop accepting, flush the queue (bounded by timeoutMs), then reject whatever is left. */
  async close(timeoutMs = 10_000) {
    this.#closed = true;
    const deadline = Date.now() + timeoutMs;
    const pause = () => new Promise((r) => setTimeout(r, 20));
    while ((this.#running || this.#queue.length) && Date.now() < deadline) await pause();
    if (!this.#running && !this.#queue.length) return;
    this.#aborted = true;
    this.#wakeSleep?.();
    this.#fail(this.#queue.splice(0));
    while (this.#running) await pause();
  }
}
