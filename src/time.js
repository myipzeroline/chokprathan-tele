const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Date -> 'YYYY-MM-DD HH:MM:SS.mmm' wall-clock time at the given UTC offset (for DATETIME columns). */
export function toDbTime(date, offsetMinutes) {
  const d = new Date(date.getTime() + offsetMinutes * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/** '+07:00' style suffix for an offset in minutes. */
export function offsetSuffix(offsetMinutes) {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** DATETIME string (already in DB timezone) -> ISO 8601 with offset, e.g. 2026-11-30T17:02:54.123+07:00 */
export function dbTimeToIso(value, offsetMinutes) {
  if (value == null) return null;
  return `${String(value).replace(' ', 'T')}${offsetSuffix(offsetMinutes)}`;
}

/** DATETIME string (in DB timezone) -> Date */
export function fromDbTime(value, offsetMinutes) {
  if (value == null) return null;
  return new Date(`${String(value).replace(' ', 'T')}${offsetSuffix(offsetMinutes)}`);
}

/**
 * Accepts ISO-8601 strings or epoch numbers (seconds or milliseconds).
 * Returns a valid Date or null.
 */
export function parseTimeInput(value) {
  if (value == null || value === '') return null;
  let d;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    d = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    d = new Date(String(value));
  }
  return Number.isNaN(d.getTime()) ? null : d;
}
