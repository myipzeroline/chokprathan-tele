/**
 * Exchange rates to Thai baht for the superadmin's Telegram fee report: how many baht one USD and one KHR are worth,
 * from a free daily source (ExchangeRate-API's open endpoint, base USD, no key), kept for an hour. null when they
 * cannot be had: the report then goes out without baht.
 */
export class FxRates {
  #cache = null;

  constructor({ url, fetchImpl = globalThis.fetch, ttlMs = 3_600_000, timeoutMs = 10_000, logger, now = () => Date.now() }) {
    this.url = url || null;
    this.fetch = fetchImpl;
    this.ttlMs = ttlMs;
    this.timeoutMs = timeoutMs;
    this.log = logger.child({ mod: 'fx' });
    this.now = now;
  }

  /** { USD: baht per USD, KHR: baht per KHR (or null when the source has no KHR) } or null. */
  async toThb() {
    if (!this.url) return null;
    if (this.#cache && this.now() - this.#cache.at < this.ttlMs) return this.#cache.rates;
    try {
      const res = await this.fetch(this.url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const thb = Number(body?.rates?.THB);
      const khr = Number(body?.rates?.KHR);
      if ((body?.base_code ?? body?.base) !== 'USD' || !(thb > 0) || !Number.isFinite(thb)) throw new Error('no USD to THB rate in the answer');
      const rates = { USD: thb, KHR: khr > 0 && Number.isFinite(khr) ? thb / khr : null };
      this.#cache = { at: this.now(), rates };
      return rates;
    } catch (err) {
      this.log.warn({ err: err.message }, 'exchange rates not available: the fee report goes out without baht');
      return null;
    }
  }
}
