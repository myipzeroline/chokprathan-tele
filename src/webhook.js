import crypto from 'node:crypto';

// Retry schedule after a failed delivery (seconds); after the last one the event is marked "failed".
const BACKOFF_SEC = [5, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 14400, 28800];

/** Signature the receiver must check: HMAC-SHA256(secret, `${timestamp}.${rawBody}`) as hex. */
export function signWebhook(secret, timestamp, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Pushes "order paid" events to the shop (WEBHOOK_URL). The state lives in aba_payment_intents
 * (webhook_status / attempts / next_at), so nothing is lost on restart. Delivery is at-least-once:
 * the receiver must ignore an X-Webhook-Id it has already processed.
 */
export class WebhookDispatcher {
  #timer = null;
  #running = false;
  #again = false;

  constructor({ pool, tables, intents, url, secret, logger, fetchImpl = globalThis.fetch, onGiveUp = () => {}, concurrency = 8 }) {
    this.concurrency = concurrency;
    this.pool = pool;
    this.t = tables;
    this.intents = intents;
    this.url = url;
    this.secret = secret;
    this.fetch = fetchImpl;
    this.onGiveUp = onGiveUp;
    this.log = logger.child({ mod: 'webhook' });
  }

  start(intervalMs = 5000) {
    this.#timer = setInterval(() => this.kick(), intervalMs);
    this.kick();
  }

  stop() {
    clearInterval(this.#timer);
  }

  kick() {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    (async () => {
      try {
        do {
          this.#again = false;
          await this.runOnce();
        } while (this.#again);
      } catch (err) {
        this.log.error({ err }, 'webhook run failed');
      } finally {
        this.#running = false;
      }
    })();
  }

  async runOnce() {
    const rows = await this.pool.query(
      `SELECT * FROM ${this.t.intents} WHERE webhook_status = 'pending' AND webhook_next_at <= NOW(3) ORDER BY id LIMIT 50`,
    );
    // several deliveries at once, so one slow response from the shop does not hold up the rest
    const queue = [...rows];
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, async () => {
      while (queue.length) await this.#deliver(queue.shift());
    }));
    return rows.length;
  }

  async #deliver(row) {
    const eventId = `evt_${row.id}_paid`;
    const body = JSON.stringify({
      id: eventId,
      type: 'payment_intent.paid',
      created_at: new Date().toISOString(),
      data: { ...this.intents.toDto(row), transaction: await this.intents.transaction(row.trx_id) },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    try {
      const res = await this.fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'aba-tele-webhook/1',
          'x-webhook-id': eventId,
          'x-webhook-timestamp': String(timestamp),
          'x-webhook-signature': signWebhook(this.secret, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await this.pool.query(
        `UPDATE ${this.t.intents} SET webhook_status = 'sent', webhook_attempts = webhook_attempts + 1, webhook_error = NULL WHERE id = ?`,
        [row.id],
      );
      this.log.info({ order: row.order_ref, eventId }, 'webhook delivered');
    } catch (err) {
      const attempts = row.webhook_attempts + 1;
      const giveUp = attempts > BACKOFF_SEC.length;
      await this.pool.query(
        `UPDATE ${this.t.intents}
            SET webhook_status = ?, webhook_attempts = ?, webhook_error = ?, webhook_next_at = NOW(3) + INTERVAL ? SECOND
          WHERE id = ?`,
        [giveUp ? 'failed' : 'pending', attempts, String(err.message).slice(0, 255),
          BACKOFF_SEC[Math.min(attempts, BACKOFF_SEC.length) - 1], row.id],
      );
      this.log.warn({ order: row.order_ref, attempts, err: err.message }, giveUp ? 'webhook gave up' : 'webhook failed, will retry');
      if (giveUp) this.onGiveUp(this.intents.toDto(row), err);
    }
  }
}
