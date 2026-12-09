// The dashboard chart's numbers: matched / not-matched money by the hour, the day or the month with the average of
// the 7 days before, and the monotone curve drawn through them. Pure functions: no DB, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hourBuckets, dayBuckets, monthBuckets, monotonePath } from '../src/console/trend.js';

const SERIES = [
  { total: (r) => r.matched_total, count: (r) => r.matched_count },
  { total: (r) => r.unmatched_total, count: (r) => r.unmatched_count },
];
const row = (field, key, { m = '0.00', mc = 0, u = '0.00', uc = 0, currency = 'USD' } = {}) => ({
  [field]: key, currency, matched_total: m, matched_count: mc, unmatched_total: u, unmatched_count: uc,
});

test('the last 24 hours: 24 buckets from the start hour, each with the same hour of the 7 days before averaged', () => {
  const rows = [
    row('hour', '2026-12-01 08', { m: '70.00', mc: 1 }), // 8 days before the last hour: not in its average
    row('hour', '2026-12-02 08', { m: '14.00', mc: 1 }),
    row('hour', '2026-12-08 08', { m: '7.00', mc: 1 }),
    row('hour', '2026-12-09 08', { m: '10.00', mc: 1 }),
    row('hour', '2026-12-09 08', { m: '999.00', mc: 9, currency: 'KHR' }),
  ];
  const b = hourBuckets({ start: '2026-12-08 09', rows, currency: 'USD', series: SERIES });
  assert.equal(b.length, 24);
  assert.deepEqual([b[0].key, b[1].key, b.at(-1).key], ['2026-12-08 09', '2026-12-08 10', '2026-12-09 08']);
  assert.deepEqual(b.at(-1).parts, [{ total: 10, count: 1 }, { total: 0, count: 0 }], 'KHR stays out of USD');
  assert.deepEqual(b.at(-1).avg, [3, 0], '(7 + 14) / 7');
  assert.deepEqual(b[0].avg, [0, 0]);
});

test('across a year end the hour keys stay right', () => {
  const b = hourBuckets({ start: '2026-12-31 20', rows: [], currency: 'USD', series: SERIES });
  assert.ok(b.some((x) => x.key === '2027-01-01 00'));
  assert.equal(b.at(-1).key, '2027-01-01 19');
  assert.deepEqual(b.at(-1).avg, [0, 0], 'no week before: the averages are 0');
});

test('days carry the average of the 7 days before each, from the prior rows too; nothing before means 0', () => {
  const prior = [row('day', '2026-12-01', { u: '7.00', uc: 1 }), row('day', '2026-12-07', { u: '7.00', uc: 1 })];
  const rows = [row('day', '2026-12-08', { u: '3.50', uc: 2 })];
  const b = dayBuckets({ from: '2026-12-08', to: '2026-12-09', rows, prior, currency: 'USD', series: SERIES });
  assert.deepEqual(b.map((x) => x.key), ['2026-12-08', '2026-12-09']);
  assert.deepEqual(b[0].parts[1], { total: 3.5, count: 2 });
  assert.equal(b[0].avg[1], 2, '1 – 7 Dec: (7 + 7) / 7');
  assert.equal(b[1].avg[1], 1.5, '2 – 8 Dec: (7 + 3.5) / 7, a day of the range counts for the next ones');
  const none = dayBuckets({ from: '2026-12-08', to: '2026-12-08', rows: [], prior: [], currency: 'USD', series: SERIES });
  assert.deepEqual(none[0].avg, [0, 0]);
});

test('a long range goes by month, without averages', () => {
  const rows = [row('day', '2026-01-20', { m: '5.00', mc: 1 }), row('day', '2026-01-31', { m: '5.00', mc: 1 }), row('day', '2026-06-01', { u: '2.00', uc: 1 })];
  const b = monthBuckets({ from: '2026-01-15', to: '2026-06-10', rows, currency: 'USD', series: SERIES });
  assert.deepEqual(b.map((x) => x.key), ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06']);
  assert.deepEqual(b[0].parts[0], { total: 10, count: 2 });
  assert.deepEqual(b[5].parts[1], { total: 2, count: 1 });
  assert.ok(b.every((x) => x.avg === null));
  assert.deepEqual(monthBuckets({ from: '2026-11-20', to: '2027-02-02', rows: [], currency: 'USD', series: SERIES }).map((x) => x.key),
    ['2026-11', '2026-12', '2027-01', '2027-02'], 'across a year end');
});

test('the curve never leaves the range of the two points it joins', () => {
  // SVG y grows downward: 100 is the axis here, 0 the top
  const pts = [{ x: 0, y: 100 }, { x: 10, y: 0 }, { x: 20, y: 100 }, { x: 30, y: 100 }, { x: 40, y: 20 }];
  const d = monotonePath(pts);
  assert.match(d, /^M0,100(C[\d.]+,[\d.]+ [\d.]+,[\d.]+ [\d.]+,[\d.]+){4}$/, d);
  const segs = d.split('C').slice(1).map((c) => c.split(' ').map((p) => p.split(',').map(Number)));
  segs.forEach(([c1, c2, end], i) => {
    const lo = Math.min(pts[i].y, pts[i + 1].y);
    const hi = Math.max(pts[i].y, pts[i + 1].y);
    for (const [, y] of [c1, c2]) assert.ok(y >= lo - 1e-9 && y <= hi + 1e-9, `segment ${i}: control y ${y} outside ${lo}..${hi}`);
    assert.deepEqual(end, [pts[i + 1].x, pts[i + 1].y]);
  });
  assert.equal(monotonePath([{ x: 0, y: 100 }]), 'M0,100');
  assert.equal(monotonePath([]), '');
});
