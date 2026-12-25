import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEntryForm, entryFormChanges, entryFormToBody } from './entry-form.js';

const entry = {
  id: 'e1', client_profile_id: 'c1', student_id: null, desired_service_id: 's1', preferred_days: null,
  preferred_times: [{ day: 1, ranges: [{ start: '14:00', end: '16:00' }] }], priority_flag: false, notes: null, status: 'open',
  seeks_regular_slot: true, accepts_one_off: false,
};

test('an untouched form sends nothing', () => {
  assert.equal(entryFormChanges(buildEntryForm(entry), entry).isEmpty, true);
});

test('changed notes are sent without the status, so a closed entry stays closed', () => {
  const { changes, expected } = entryFormChanges({ ...buildEntryForm(entry), notes: 'רק בבוקר ' }, entry);
  assert.deepEqual(changes, { notes: 'רק בבוקר' });
  assert.deepEqual(expected, { notes: null });
});

test('a changed time range is sent with the ranges that were loaded', () => {
  const form = buildEntryForm(entry);
  form.preferredTimesByDay = { 1: [{ start: '15:00', end: '16:00' }] };
  const { changes, expected } = entryFormChanges(form, entry);
  assert.deepEqual(changes, { preferred_times: [{ day: 1, ranges: [{ start: '15:00', end: '16:00' }] }] });
  assert.deepEqual(expected, { preferred_times: entry.preferred_times });
});

test('joining the one-off offers sends only that', () => {
  const { changes, expected } = entryFormChanges({ ...buildEntryForm(entry), acceptsOneOff: true }, entry);
  assert.deepEqual([changes, expected], [{ accepts_one_off: true }, { accepts_one_off: false }]);
});

test('empty choices are null, not empty text', () => {
  const body = entryFormToBody(buildEntryForm(null));
  assert.equal(body.client_profile_id, null);
  assert.equal(body.preferred_days, null);
  assert.equal(body.status, 'open');
  assert.deepEqual([body.seeks_regular_slot, body.accepts_one_off], [true, false]);
});
