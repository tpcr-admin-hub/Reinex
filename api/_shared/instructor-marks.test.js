import test from 'node:test';
import assert from 'node:assert/strict';

import { instructorMarkRefusal, isMarkedByOffice } from './instructor-marks.js';

const code = (requestedStatus, participant = {}, sendsDecision = false) => (
  instructorMarkRefusal({ requestedStatus, participant: { participant_status: 'scheduled', ...participant }, sendsDecision })?.code ?? null
);

test('an instructor says who came and who did not, and undoes it', () => {
  for (const from of ['scheduled', 'attended', 'no_show']) {
    for (const to of ['scheduled', 'attended', 'no_show']) assert.equal(code(to, { participant_status: from }), null, `${from} -> ${to}`);
  }
});

test('a cancellation is the office\'s, to make and to change', () => {
  assert.equal(code('cancelled_student'), 'cancellation_is_for_the_office');
  assert.equal(code('cancelled_clinic'), 'cancellation_is_for_the_office');
  assert.equal(code('attended', { participant_status: 'cancelled_clinic' }), 'cancellation_is_for_the_office');
});

test('a mark that the office made or approved is closed to the instructor, until it goes back to scheduled', () => {
  const office = new Set(['office-user']);
  const by = (participant_status, attendance_confirmed_by) => isMarkedByOffice({ participant_status, attendance_confirmed_by }, office);
  assert.deepEqual([by('no_show', 'office-user'), by('no_show', 'teacher'), by('attended', null), by('scheduled', 'office-user')], [true, false, false, false]);
  assert.equal(instructorMarkRefusal({ requestedStatus: 'attended', participant: { participant_status: 'no_show' }, sendsDecision: false, markedByOffice: true }).code, 'mark_handled_by_the_office');
});

test('a waiver or a pay decision is the office\'s, and closes the mark', () => {
  assert.equal(code('no_show', {}, true), 'finance_decision_is_for_the_office');
  assert.equal(code('attended', { participant_status: 'no_show', charge_waived_at: '2026-12-01' }), 'finance_decision_is_for_the_office');
});
