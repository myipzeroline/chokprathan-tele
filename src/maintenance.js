/**
 * Once a day (local calendar day): drop request-log rows past the retention, re-check the whole change-log hash
 * chain (new breaks are alerted once), and post the chain's end (id + hash) to the platform Telegram chat.
 * The posted checkpoint is a copy outside the database, so cutting rows off the end can be proven too.
 */
export class Maintenance {
  #lastDay = null;
  #knownBreaks = new Set();

  constructor({ audit, requestLog, alerts = null, requestLogDays, tzOffsetMinutes, logger }) {
    this.audit = audit;
    this.requestLog = requestLog;
    this.alerts = alerts;
    this.days = requestLogDays;
    this.tz = tzOffsetMinutes;
    this.log = logger.child({ mod: 'maintenance' });
  }

  #localDay(now) {
    return new Date(now.getTime() + this.tz * 60_000).toISOString().slice(0, 10);
  }

  /** Runs the daily work once per local day; a failed run is tried again on the next tick. Returns whether it ran. */
  async tick(now = new Date()) {
    const day = this.#localDay(now);
    if (day === this.#lastDay) return false;
    try {
      await this.runDaily();
      this.#lastDay = day;
    } catch (err) {
      this.log.error({ err }, 'daily maintenance failed, will try again');
    }
    return true;
  }

  async runDaily() {
    const purged = await this.requestLog.purge(this.days);
    // the whole chain every day: a rewrite of an already-checked row is caught too
    const verify = await this.audit.verify({});
    if (verify.ok) {
      await this.audit.record({ action: 'audit.verified', merchantId: null, details: { checked: verify.checked, lastId: verify.lastId } });
    } else {
      const found = verify.breaks?.length ? verify.breaks : [{ id: verify.brokenAt, reason: verify.reason }];
      const fresh = found.filter((b) => !this.#knownBreaks.has(b.id));
      for (const b of fresh) this.#knownBreaks.add(b.id);
      if (fresh.length) {
        await this.audit.record({ action: 'audit.broken', merchantId: null, details: { breaks: fresh, breakCount: verify.breakCount ?? fresh.length } });
        this.alerts?.system(`⚠️ พบ log ผิดปกติ ${fresh.map((b) => `#${b.id} (${b.reason})`).join(', ')} ตรวจด้วย npm run audit:verify`);
      }
    }
    if (verify.lastId != null) this.alerts?.system(`🔐 Audit checkpoint #${verify.lastId} ${verify.lastHash}`);
    this.log.info({ purged, chainOk: verify.ok, breaks: verify.breakCount ?? 0, lastId: verify.lastId }, 'daily maintenance done');
    return { purged, verify };
  }
}
