import test from 'node:test';
import assert from 'node:assert/strict';
import { formatShortDateRange, getNextWeekRangeDateStrings, getRestOfWeekRangeDateStrings } from './localDate.js';

test('"this week" runs from today to Saturday, and "next week" from Sunday to Saturday', () => {
  assert.deepEqual(getRestOfWeekRangeDateStrings('2026-12-30'), { start: '2026-12-30', end: '2027-01-02' });
  assert.deepEqual(getRestOfWeekRangeDateStrings('2027-01-02'), { start: '2027-01-02', end: '2027-01-02' });
  assert.deepEqual(getNextWeekRangeDateStrings('2026-12-30'), { start: '2027-01-03', end: '2027-01-09' });
});

test('a range is written short, and one day once', () => {
  assert.equal(formatShortDateRange('2026-12-30', '2027-01-02'), '30.12–2.1');
  assert.equal(formatShortDateRange('2027-01-02', '2027-01-02'), '2.1');
  assert.equal(formatShortDateRange('', ''), '');
});
