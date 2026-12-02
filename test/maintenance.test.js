// Daily housekeeping: request-log retention, incremental chain check, checkpoint to the platform chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { Maintenance } from '../src/maintenance.js';

const logger = pino({ level: 'silent' });

function fakes(verifyResults) {
  const calls = { purge: [], verify: [], records: [], alerts: [] };
  const queue = [...verifyResults];
  return {
    calls,
    audit: {
      verify: async (opts) => {
        calls.verify.push(opts);
        return queue.shift();
      },
      record: async (e) => {
        calls.records.push(e);
        return null;
      },
    },
    requestLog: {
      purge: async (days) => {
        calls.purge.push(days);
        return 3;
      },
    },
    alerts: { system: (text) => calls.alerts.push(text) },
  };
}

test('maintenance runs once a day: purge, verify, checkpoint', async () => {
  const f = fakes([
    { ok: true, checked: 9, lastId: 9, lastHash: 'abc', brokenAt: null, reason: null },
    { ok: true, checked: 1, lastId: 10, lastHash: 'def', brokenAt: null, reason: null },
  ]);
  const m = new Maintenance({ ...f, requestLogDays: 180, tzOffsetMinutes: 420, logger });
  assert.equal(await m.tick(new Date('2026-12-01T03:00:00Z')), true);
  assert.deepEqual(f.calls.purge, [180]);
  assert.ok(f.calls.alerts[0].includes('#9 abc'), f.calls.alerts[0]);
  assert.equal(f.calls.records[0].action, 'audit.verified');
  assert.equal(await m.tick(new Date('2026-12-01T09:00:00Z')), false, 'same local day');
  assert.equal(await m.tick(new Date('2026-12-02T03:00:00Z')), true);
  assert.deepEqual(f.calls.verify[1], {}, 'the whole chain is checked every day');
});

test('a broken chain raises an alert and is logged', async () => {
  const f = fakes([{ ok: false, checked: 4, lastId: 4, lastHash: 'x', brokenAt: 5, reason: 'hash_mismatch' }]);
  const m = new Maintenance({ ...f, requestLogDays: 180, tzOffsetMinutes: 420, logger });
  await m.tick(new Date('2026-12-01T03:00:00Z'));
  assert.ok(f.calls.alerts.some((t) => t.includes('#5')), f.calls.alerts.join('|'));
  assert.equal(f.calls.records[0].action, 'audit.broken');
});

test('a failed daily run is tried again later the same day', async () => {
  const f = fakes([{ ok: true, checked: 1, lastId: 1, lastHash: 'a', brokenAt: null, reason: null, breaks: [], breakCount: 0 }]);
  let failOnce = true;
  f.requestLog.purge = async (days) => {
    f.calls.purge.push(days);
    if (failOnce) {
      failOnce = false;
      throw new Error('database down');
    }
    return 0;
  };
  const m = new Maintenance({ ...f, requestLogDays: 180, tzOffsetMinutes: 420, logger });
  await m.tick(new Date('2026-12-01T03:00:00Z'));
  assert.equal(await m.tick(new Date('2026-12-01T03:10:00Z')), true, 'runs again after a failure');
  assert.equal(f.calls.purge.length, 2);
  assert.equal(f.calls.verify.length, 1);
});

test('a known break is alerted once, a new break again', async () => {
  const broken = (ids) => ({ ok: false, checked: 9, lastId: 9, lastHash: 'h', brokenAt: ids[0], reason: 'hash_mismatch', breaks: ids.map((id) => ({ id, reason: 'hash_mismatch' })), breakCount: ids.length });
  const f = fakes([broken([5]), broken([5]), broken([5, 8])]);
  const m = new Maintenance({ ...f, requestLogDays: 180, tzOffsetMinutes: 420, logger });
  await m.tick(new Date('2026-12-01T03:00:00Z'));
  await m.tick(new Date('2026-12-02T03:00:00Z'));
  await m.tick(new Date('2026-12-03T03:00:00Z'));
  const warnings = f.calls.alerts.filter((t) => t.startsWith('⚠️'));
  assert.equal(warnings.length, 2, warnings.join(' | '));
  assert.ok(warnings[0].includes('#5'));
  assert.ok(warnings[1].includes('#8') && !warnings[1].includes('#5'), warnings[1]);
});
