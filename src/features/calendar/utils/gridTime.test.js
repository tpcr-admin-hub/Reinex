// The computer stands in New York and the farm in Israel: what the calendar shows and saves is the farm's clock.
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { clockOfGridDate, gridNow, instantOfGridDate, toGridTime } from './gridTime.js';
import { gridSpan, mapInstancesToEvents } from './fullcalendar-adapter.js';
import { buildLessonEditBaseline } from './lessonEditForm.js';
import { buildLessonMoveBody } from './lessonMoveRequest.js';
import { getTodayLocalDateString } from './localDate.js';
import { offerBooking } from './oneOffOffers.js';
import { formatDateDisplay, formatTimeDisplay } from './timeGrid.js';
import { todayKey } from '../../../lib/local-time.js';

process.env.TZ = 'America/New_York';

const LESSON = '2026-12-31T12:00:00.000Z'; // 14:00 at the farm, 07:00 on this computer

test('this file runs in another time zone than the farm', () => {
  assert.equal(new Date(LESSON).getHours(), 7);
});

test('a lesson stands on the grid at the farm\'s hour, and ends there too', () => {
  const [event] = mapInstancesToEvents([{ id: 'l', instructor_employee_id: 'i', datetime_start: LESSON, duration_minutes: 45 }]);
  assert.equal(event.start, '2026-12-31T14:00:00');
  assert.equal(event.end, '2026-12-31T14:45:00');
  // 00:30 at the farm is still the day before on this computer.
  assert.deepEqual(gridSpan('2026-12-31T22:30:00.000Z', 30), { start: '2027-01-01T00:30:00', end: '2027-01-01T01:00:00' });
});

test('what is read back from the grid is saved as the farm\'s hour', () => {
  const picked = new Date(2026, 11, 31, 14, 0);
  assert.equal(clockOfGridDate(picked), '14:00');
  assert.equal(instantOfGridDate(picked), LESSON);
  assert.equal(instantOfGridDate(new Date('x')), null);
  assert.equal(toGridTime('x'), '');
});

test('the lesson window, the edit form, a move and an offer keep the same hour', () => {
  assert.equal(formatTimeDisplay(LESSON), '14:00');
  assert.match(formatDateDisplay('2026-12-31T22:30:00.000Z'), /1 בינואר/);
  const baseline = buildLessonEditBaseline({ datetime_start: LESSON });
  assert.deepEqual([baseline.date, baseline.time], ['2026-12-31', '14:00']);
  const moved = buildLessonMoveBody({
    orgId: 'o', instance: { id: 'l', version: 1 }, localStart: { dateKey: '2026-12-31', clock: '15:15' }, instructorId: 'i', override: { enabled: false },
  });
  assert.equal(moved.datetime_start, '2026-12-31T13:15:00.000Z');
  const { selection } = offerBooking({ slot: { date: '2026-12-31', instructor_id: 'i' }, person: { duration_minutes: 45 }, time: '14:00' });
  assert.equal(clockOfGridDate(selection.start), '14:00');
});

test('today and now are the farm\'s', () => {
  assert.equal(getTodayLocalDateString(), todayKey());
  assert.equal(gridNow().slice(0, 10), todayKey());
});
