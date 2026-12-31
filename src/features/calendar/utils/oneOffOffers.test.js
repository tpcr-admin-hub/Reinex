import assert from 'node:assert/strict';
import test from 'node:test';

import { contactBody, groupOffers, isLessonOfPerson, offerBooking, offerCountLabel, offerKey, stopOffersChange } from './oneOffOffers.js';

const candidate = (id, client, outcome) => ({ entry_id: id, client_profile_id: client, last_contact: outcome ? { outcome } : null });
const slot = (start, candidates, extra = {}) => ({ id: start, kind: 'free', date: '2026-06-01', instructor_id: 'dana', start, candidates, ...extra });

test('a person who fits several places of an instructor on a day is counted once, and a refusal is not counted', () => {
  const groups = groupOffers({ slots: [
    slot('10:00', [candidate('a', 'c1'), candidate('b', 'c2', 'not_now')]),
    slot('08:00', [candidate('a', 'c1'), candidate('c', 'c3', 'no_answer')]),
    slot('08:00', [candidate('a', 'c1')], { date: '2026-06-02' }),
  ] });
  const monday = groups.get(offerKey('dana', '2026-06-01'));
  assert.equal(monday.count, 2);
  assert.deepEqual(monday.slots.map((row) => row.start), ['08:00', '10:00']);
  assert.equal(groups.get(offerKey('dana', '2026-06-02')).count, 1);
  assert.equal(groupOffers(undefined).size, 0);
});

test('the label of one person is singular', () => {
  assert.equal(offerCountLabel(1), 'מתאים אחד להצעת מפגש');
  assert.equal(offerCountLabel(3), '3 מתאימים להצעת מפגש');
});

test('booking opens with the hour, the length of the service, and the student or the client', () => {
  const person = { client_profile_id: 'c1', student_id: null, service_id: 'ride', duration_minutes: 45 };
  const booking = offerBooking({ slot: slot('08:00', []), person, time: '08:15' });
  assert.equal(booking.selection.start.getMinutes(), 15);
  assert.equal(booking.selection.end - booking.selection.start, 45 * 60000);
  assert.deepEqual(booking.participant, { client_profile_id: 'c1' });
  assert.deepEqual(offerBooking({ slot: slot('08:00', []), person: { ...person, student_id: 's1' }, time: '08:15' }).participant, { student_id: 's1' });
});

test('stopping the offers keeps the wait for a regular place', () => {
  assert.deepEqual(stopOffersChange({ seeks_regular_slot: true }), { accepts_one_off: false });
  assert.deepEqual(stopOffersChange({ seeks_regular_slot: false }), { status: 'closed' });
});

test('the hour of a call is the farm\'s hour', () => {
  assert.equal(new Date(contactBody({ slot: slot('08:00', []), candidate: candidate('a', 'c1'), time: '08:00', outcome: 'no_answer' }).offered_start).toISOString(), '2026-06-01T05:00:00.000Z');
});

test('an offer is accepted only by a lesson of the person it was for', () => {
  const customer = { student_id: null, client_profile_id: 'c1' };
  const student = { student_id: 's1', client_profile_id: 'c2' };
  assert.equal(isLessonOfPerson({ student_ids: [], client_profile_ids: ['c1'] }, customer), true);
  assert.equal(isLessonOfPerson({ student_ids: ['s1'], client_profile_ids: [] }, student), true);
  assert.equal(isLessonOfPerson({ student_ids: ['s9'], client_profile_ids: ['c9'] }, customer), false);
  assert.equal(isLessonOfPerson(undefined, student), false);
});
