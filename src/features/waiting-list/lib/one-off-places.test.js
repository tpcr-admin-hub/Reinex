import assert from 'node:assert/strict';
import test from 'node:test';

import { listOneOffPlaces, oneOffBlockedReason, oneOffRange } from './one-off-places.js';

test('the range is the longest that one-off-offers takes', () => {
  assert.deepEqual(oneOffRange('2026-12-31'), { start_date: '2026-12-31', end_date: '2027-01-13' });
});

test('an entry that cannot get offers says what is missing', () => {
  const entry = { accepts_one_off: true, one_off_days: null, preferred_days: [1], preferred_times: [] };
  assert.equal(oneOffBlockedReason(entry), '');
  assert.match(oneOffBlockedReason({ ...entry, accepts_one_off: false }), /לא סומן/);
  assert.match(oneOffBlockedReason({ ...entry, preferred_days: [] }), /לא נבחרו ימים/);
  assert.match(oneOffBlockedReason({ ...entry, one_off_days: [], one_off_times: [] }), /לא נבחרו ימים/, 'days of its own replace the regular ones');
  assert.match(oneOffBlockedReason({ ...entry, service: { is_active: false } }), /הושבת/);
});

test('the places are in the order of the calendar, and say whether a lesson is joined or new', () => {
  const slot = (overrides) => ({
    id: 'a', kind: 'free', date: '2027-01-05', instructor_id: 'dana', instructor_name: 'דנה לוי',
    candidates: [{ start_times: ['09:00', '09:15', '10:00'], last_contact: null }], ...overrides,
  });
  const places = listOneOffPlaces({ slots: [
    slot({}),
    slot({ id: 'b', kind: 'seat', seats: 2, date: '2027-01-04', candidates: [{ start_times: ['11:00'], last_contact: { outcome: 'not_now' } }] }),
  ] });
  assert.deepEqual(places.map(({ key, joins, seats, declined }) => [key, joins, seats, declined]), [['b', true, 2, true], ['a', false, 0, false]]);
  assert.equal(places[0].when, 'יום שני · 04.01.2027 · 11:00');
  assert.equal(places[1].when, 'יום שלישי · 05.01.2027 · התחלה בין 09:00 ל-10:00');
  assert.equal(places[1].to, '/calendar?date=2027-01-05&offers=dana');
  assert.deepEqual(listOneOffPlaces(null), []);
});
