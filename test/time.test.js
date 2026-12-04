// Calendar-day ranges for reports and lists. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayRange, DayRangeError } from '../src/time.js';

test('a day that is not on the calendar is refused', () => {
  for (const [from, to] of [['2026-11-31', '2026-12-01'], ['2026-02-29', '2026-03-01'], ['2026-12-01', '2026-12-32'], ['2026-13-01', '2026-13-02'], ['2026-00-10', '2026-01-10']]) {
    assert.throws(() => dayRange(from, to), (err) => err instanceof DayRangeError && err.message === 'ไม่มีวันที่นี้ในปฏิทิน', `${from}..${to}`);
  }
  assert.equal(dayRange('2028-02-29', '2028-03-01').toTs, '2028-03-02 00:00:00.000', 'a leap day exists');
  assert.deepEqual(dayRange('2026-11-30', '2026-11-30'), { from: '2026-11-30', to: '2026-11-30', fromTs: '2026-11-30 00:00:00.000', toTs: '2026-12-01 00:00:00.000' });
});
