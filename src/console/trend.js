// The dashboard chart's numbers, with no DOM: matched / not-matched money by the hour, the day or the month with the
// average of the same hour (or day) of the 7 days before, and the monotone curve drawn through the points.
// Keys are local wall time: hours 'YYYY-MM-DD HH', days 'YYYY-MM-DD', months 'YYYY-MM' (handled as UTC dates).

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const hourMs = (key) => Date.parse(`${key.replace(' ', 'T')}:00:00Z`);
const hourKey = (ms) => new Date(ms).toISOString().slice(0, 13).replace('T', ' ');
const dayMs = (key) => Date.parse(`${key}T00:00:00Z`);
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const WEEK = [1, 2, 3, 4, 5, 6, 7];

const zero = (series) => series.map(() => ({ total: 0, count: 0 }));

/** One currency's rows summed per key: key -> [{ total, count } per series]. */
function sums(rows, keyOf, currency, series) {
  const by = new Map();
  for (const r of rows) {
    if (r.currency !== currency) continue;
    const key = keyOf(r);
    const parts = by.get(key) ?? zero(series);
    series.forEach((sr, i) => {
      parts[i].total += Number(sr.total(r) ?? 0);
      parts[i].count += Number(sr.count(r) ?? 0);
    });
    by.set(key, parts);
  }
  return by;
}

/** Per series: the sum over `keys` divided by how many keys there are (a key without money counts as 0). */
const averageOf = (by, keys, series) => series.map((_, i) => keys.reduce((a, k) => a + (by.get(k)?.[i].total ?? 0), 0) / keys.length);

/** 24 hours from `start`, each with the same hour of the 7 days before averaged (rows: that week and the 24 hours). */
export function hourBuckets({ start, rows, currency, series }) {
  const by = sums(rows, (r) => r.hour, currency, series);
  const t0 = hourMs(start);
  return Array.from({ length: 24 }, (_, i) => {
    const ms = t0 + i * HOUR;
    const key = hourKey(ms);
    return { key, parts: by.get(key) ?? zero(series), avg: averageOf(by, WEEK.map((k) => hourKey(ms - k * DAY)), series) };
  });
}

/** Every day from `from` to `to`, each with the average of the 7 days before it (from `prior`, then the range itself). */
export function dayBuckets({ from, to, rows, prior = [], currency, series }) {
  const by = sums([...prior, ...rows], (r) => r.day, currency, series);
  const out = [];
  for (let ms = dayMs(from); ms <= dayMs(to) && out.length < 400; ms += DAY) {
    const key = dayKey(ms);
    out.push({ key, parts: by.get(key) ?? zero(series), avg: averageOf(by, WEEK.map((k) => dayKey(ms - k * DAY)), series) });
  }
  return out;
}

/** Every month from `from`'s to `to`'s (daily rows summed), with no averages. */
export function monthBuckets({ from, to, rows, currency, series }) {
  const by = sums(rows, (r) => r.day.slice(0, 7), currency, series);
  const out = [];
  let [y, m] = from.slice(0, 7).split('-').map(Number);
  const last = to.slice(0, 7);
  for (let key = ''; key !== last && out.length < 400;) {
    key = `${y}-${String(m).padStart(2, '0')}`;
    out.push({ key, parts: by.get(key) ?? zero(series), avg: null });
    if (++m > 12) [y, m] = [y + 1, 1];
  }
  return out;
}

const num = (v) => String(Math.round(v * 100) / 100);

/**
 * A smooth SVG path through points ordered by x that never overshoots: between two points the curve stays within
 * their y range (Steffen's monotone tangents), so it touches the axis at a zero and never dips below it.
 */
export function monotonePath(points) {
  const n = points.length;
  if (!n) return '';
  const p = points;
  let d = `M${num(p[0].x)},${num(p[0].y)}`;
  if (n === 1) return d;
  const h = [];
  const s = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(p[i + 1].x - p[i].x);
    s.push(h[i] ? (p[i + 1].y - p[i].y) / h[i] : 0);
  }
  const m = p.map((_, i) => {
    if (i === 0) return s[0];
    if (i === n - 1) return s[n - 2];
    const [s0, s1, h0, h1] = [s[i - 1], s[i], h[i - 1], h[i]];
    const mid = (s0 * h1 + s1 * h0) / (h0 + h1);
    return (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(mid)) || 0;
  });
  for (let i = 0; i < n - 1; i++) {
    const third = h[i] / 3;
    d += `C${num(p[i].x + third)},${num(p[i].y + m[i] * third)} ${num(p[i + 1].x - third)},${num(p[i + 1].y - m[i + 1] * third)} ${num(p[i + 1].x)},${num(p[i + 1].y)}`;
  }
  return d;
}
