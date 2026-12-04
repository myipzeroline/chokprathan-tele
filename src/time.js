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

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export class DayRangeError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
    this.code = 'invalid_request';
  }
}

/** A YYYY-MM-DD that is a real day (no 2026-11-31 or 2026-02-29, which Date.parse would roll into the next month). */
const onCalendar = (day) => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
};

/** Calendar days [from, to] (YYYY-MM-DD, DB local time) -> DATETIME bounds [fromTs, toTs). At most 366 days. */
export function dayRange(from, to) {
  if (!DAY_RE.test(from ?? '') || !DAY_RE.test(to ?? '')) throw new DayRangeError('วันที่ต้องเป็นรูปแบบ YYYY-MM-DD');
  if (!onCalendar(from) || !onCalendar(to)) throw new DayRangeError('ไม่มีวันที่นี้ในปฏิทิน');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (!(days >= 0) || days > 366) throw new DayRangeError('ช่วงวันที่ไม่ถูกต้อง (สูงสุด 366 วัน)');
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return { from, to, fromTs: `${from} 00:00:00.000`, toTs: `${end} 00:00:00.000` };
}
