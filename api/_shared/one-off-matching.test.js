import assert from 'node:assert/strict';
import test from 'node:test';

import { buildOneOffSlots, oneOffPreference } from './one-off-matching.js';
import { localDateTimeToUtc } from './local-time.js';

// 2026-06-01 is a Monday.
const MONDAY = '2026-06-01';
const at = (clock, date = MONDAY) => new Date(localDateTimeToUtc(date, clock)).toISOString();
const entry = (id, extra = {}) => ({
  id, client_profile_id: `client-${id}`, desired_service_id: 'ride', status: 'open', accepts_one_off: true, priority_flag: false,
  preferred_days: [1], preferred_times: null, created_at: '2026-05-01T00:00:00Z', service: { duration_minutes: 45 }, ...extra,
});
const hours = (start, end, day = 1) => ({ preferred_times: [{ day, ranges: [{ start, end }] }] });
const lesson = (id, clock, clients = [], extra = {}) => ({
  id, instructor_employee_id: 'dana', service_id: 'ride', datetime_start: at(clock), duration_minutes: 60, status: 'scheduled',
  participants: clients.map((client) => ({ client_profile_id: client, participant_status: 'scheduled' })), ...extra,
});
const build = (extra = {}) => buildOneOffSlots({
  startDate: MONDAY, endDate: MONDAY, now: new Date(at('06:00')),
  instructors: [{ id: 'dana', is_active: true }],
  capabilities: [{ employee_id: 'dana', service_id: 'ride', max_students: 1, availability_windows: [{ day: 1, start: '08:00', end: '12:00' }] }],
  entries: [entry('a')],
  ...extra,
});
const shape = (slots) => slots.map((slot) => `${slot.kind} ${slot.start}-${slot.end} ${slot.candidates.map((row) => row.entry_id).join(',')}`);

test('a free stretch is what is left of the availability after lessons and breaks', () => {
  assert.deepEqual(shape(build()), ['free 08:00-12:00 a']);
  const slots = build({
    lessons: [lesson('l1', '09:00', ['x']), lesson('gone', '08:00', ['x'], { status: 'cancelled' })],
    breaks: [{ instructor_employee_id: 'dana', datetime_start: at('11:00'), duration_minutes: 30 }],
  });
  assert.deepEqual(shape(slots), ['free 08:00-09:00 a', 'free 10:00-11:00 a'], 'the last half hour is shorter than the lesson');
  assert.deepEqual(slots[0].candidates[0].start_times, ['08:00', '08:15']);
});

test('no offer on a day of leave, in the past, or from someone who does not teach the service', () => {
  assert.deepEqual(build({ fullLeaveDays: [{ employee_id: 'dana', leave_date: MONDAY }] }), []);
  assert.deepEqual(shape(build({ now: new Date(at('10:00')) })), ['free 10:00-12:00 a']);
  assert.deepEqual(build({ now: new Date(at('10:00', '2026-06-02')) }), []);
  assert.deepEqual(build({ entries: [entry('a', { desired_service_id: 'other' })] }), []);
  assert.deepEqual(build({ instructors: [{ id: 'dana', is_active: false }] }), []);
});

test('a day without hours means any hour of it; nothing given is not any time', () => {
  assert.equal(oneOffPreference(entry('a', { preferred_days: null }), 'monday'), null);
  assert.equal(oneOffPreference(entry('a'), 'tuesday'), null);
  assert.equal(oneOffPreference(entry('a'), 'monday').match, 'flexible');
  assert.equal(oneOffPreference(entry('a', hours('08:00', '09:00')), 'monday').match, 'exact');
  assert.deepEqual(build({ entries: [entry('a', { preferred_days: [] })] }), []);
  assert.deepEqual(build({ entries: [entry('a', hours('08:00', '08:30'))] }), [], 'the whole lesson must fit');
  assert.deepEqual(build({ entries: [entry('a', hours('11:00', '14:00'))] })[0].candidates[0].start_times, ['11:00', '11:15']);
});

test('days of their own for single lessons replace those of the regular place', () => {
  const own = { one_off_days: [2], one_off_times: [{ day: 2, ranges: [{ start: '10:00', end: '12:00' }] }] };
  assert.equal(oneOffPreference(entry('a', own), 'monday'), null);
  assert.equal(oneOffPreference(entry('a', own), 'tuesday').match, 'exact');
  assert.equal(oneOffPreference(entry('a', { one_off_days: [] }), 'monday'), null, 'own days asked for and none given');
  assert.equal(oneOffPreference(entry('a', { one_off_days: null }), 'monday').match, 'flexible');
});

test('only who asked for offers, is not suspended, and has no lesson that day', () => {
  assert.deepEqual(build({ entries: [entry('a', { accepts_one_off: false }), entry('b', { status: 'closed' })] }), []);
  assert.deepEqual(shape(build({ entries: [entry('a', { status: 'matched' })] })), ['free 08:00-12:00 a']);
  assert.deepEqual(build({ isSuspended: () => true }), []);
  assert.deepEqual(build({ lessons: [lesson('l1', '16:00', ['client-a'])] }), []);
  const cancelled = lesson('l1', '16:00');
  cancelled.participants = [{ client_profile_id: 'client-a', participant_status: 'cancelled_student' }];
  assert.equal(build({ lessons: [cancelled] }).length, 1);
});

test('an open seat joins the existing lesson; a full lesson and one with nobody do not', () => {
  const group = { employee_id: 'dana', service_id: 'ride', max_students: 2, availability_windows: [{ day: 1, start: '09:00', end: '10:00' }] };
  const seat = build({ capabilities: [group], lessons: [lesson('l1', '09:00', ['x'])] });
  assert.deepEqual(shape(seat), ['seat 09:00-10:00 a']);
  assert.equal(seat[0].lesson_instance_id, 'l1');
  assert.deepEqual(build({ capabilities: [group], lessons: [lesson('l1', '09:00', ['x', 'y'])] }), []);
  assert.deepEqual(build({ capabilities: [group], lessons: [lesson('l1', '09:00')] }), []);
});

test('the order: exact hours, then priority, then the longest wait; whoever said not now goes last and is not counted', () => {
  const [slot] = build({
    entries: [
      entry('flex', { created_at: '2026-01-01T00:00:00Z' }),
      entry('late', { ...hours('08:00', '12:00'), created_at: '2026-05-02T00:00:00Z' }),
      entry('early', { ...hours('08:00', '12:00'), created_at: '2026-03-02T00:00:00Z' }),
      entry('no', { ...hours('08:00', '12:00'), created_at: '2026-01-02T00:00:00Z' }),
      entry('urgent', { ...hours('08:00', '12:00'), priority_flag: true }),
    ],
    contacts: [
      { waiting_list_entry_id: 'no', instructor_employee_id: 'dana', offered_start: at('08:00'), outcome: 'no_answer', created_at: '2026-05-30T08:00:00Z' },
      { waiting_list_entry_id: 'no', instructor_employee_id: 'dana', offered_start: at('08:00'), outcome: 'not_now', created_at: '2026-05-30T09:00:00Z' },
      { waiting_list_entry_id: 'late', instructor_employee_id: 'dana', offered_start: at('08:00', '2026-06-08'), outcome: 'not_now', created_at: '2026-05-30T09:00:00Z' },
    ],
  });
  assert.deepEqual(slot.candidates.map((row) => row.entry_id), ['urgent', 'early', 'late', 'flex', 'no']);
  assert.equal(slot.count, 4, 'a refusal of another day does not count here');
});

test('one person with two entries is one person', () => {
  const [slot] = build({ entries: [entry('a'), entry('b', { client_profile_id: 'client-a' })] });
  assert.equal(slot.count, 1);
});
