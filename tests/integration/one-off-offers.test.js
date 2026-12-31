/**
 * Offers of a single lesson from the waiting list (GET and POST /api/one-off-offers), against a local
 * Supabase stack: who may read them, who is offered, the calls log, and the entry's own switches.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import calendar from '../../api/calendar/index.js';
import offers from '../../api/one-off-offers/index.js';
import waitingList from '../../api/waiting-list/index.js';
import matches from '../../api/waiting-list-matches/index.js';
import { addDays, localDateTimeToUtc, todayKey, weekdayOfDateKey } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents } from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

describe('one-off offers (local stack)', () => {
  let org;
  let other;
  let teacher;
  let students;
  const day = addDays(todayKey(), 10);
  const weekday = weekdayOfDateKey(day);
  const read = (as = org, query = { start_date: day, end_date: day }) => call(offers, org, { method: 'GET', as, query });
  const contact = (body) => call(offers, org, { body });
  const save = (body, method = 'POST') => call(waitingList, org, { method, body });

  before(async () => {
    org = await seedOrg('oneoff');
    other = await seedOrg('oneoff-foreign');
    teacher = await seedMember(org.orgId, 'oneoff-teacher', 'member');
    students = await seedStudents(org, 3, 'ממתין');
    await admin.from('instructor_service_capabilities')
      .update({ availability_windows: [{ day: weekday, start: '08:00', end: '12:00' }] }).eq('org_id', org.orgId);
  });

  it('an entry asks for a regular place, for offers, or for both, and never for neither', async () => {
    const base = { client_profile_id: students[0].clientProfileId, desired_service_id: org.serviceId, preferred_days: [weekday] };
    const refused = await save({ ...base, seeks_regular_slot: false });
    assertStatus(refused, 400);
    assert.equal(refused.body.message, 'waiting_list_request_missing');
    const regular = await save(base);
    assertStatus(regular, 200);
    assert.deepEqual([regular.body.seeks_regular_slot, regular.body.accepts_one_off], [true, false]);
    assert.deepEqual((await read()).body.slots, [], 'nobody asked for offers');
    assertStatus(await save({ id: regular.body.id, seeks_regular_slot: false }, 'PUT'), 400);

    const onlyOffers = await save({ id: regular.body.id, seeks_regular_slot: false, accepts_one_off: true }, 'PUT');
    assertStatus(onlyOffers, 200);
    const found = await call(matches, org, { method: 'GET', query: { scope: 'template_manager', mode: 'clear_space' } });
    assertStatus(found, 200);
    assert.doesNotMatch(JSON.stringify(found.body), new RegExp(regular.body.id), 'not offered a regular place');
  });

  it('the office sees who can be called, without the identity number, and an instructor does not', async () => {
    assertStatus(await read(teacher), 403);
    for (const query of [{}, { start_date: day, end_date: addDays(day, -1) }, { start_date: day, end_date: addDays(day, 14) }]) assertStatus(await read(org, query), 400);
    const result = await read();
    assertStatus(result, 200);
    assert.equal(result.body.slots.length, 1);
    const [slot] = result.body.slots;
    assert.deepEqual([slot.kind, slot.start, slot.end, slot.count, slot.instructor_id], ['free', '08:00', '12:00', 1, org.employeeId]);
    const person = result.body.people[slot.candidates[0].entry_id];
    const range = { start_date: day, end_date: day };
    assert.equal((await read(org, { ...range, entry_id: slot.candidates[0].entry_id })).body.slots.length, 1);
    assert.ok(slot.instructor_name);
    assert.deepEqual((await read(org, { ...range, entry_id: org.employeeId })).body.slots, [], 'the places of one entry only');
    assertStatus(await read(org, { ...range, entry_id: 'x' }), 400);
    assert.equal(person.student_id, students[0].studentId);
    assert.equal('identity_number' in person, false);
  });

  it('a call is saved with who made it, and only for an entry and an instructor of the org', async () => {
    const [slot] = (await read()).body.slots;
    const body = { waiting_list_entry_id: slot.candidates[0].entry_id, instructor_employee_id: org.employeeId, offered_start: localDateTimeToUtc(day, '08:00'), outcome: 'not_now' };
    assertStatus(await contact({ ...body, outcome: 'maybe' }), 400);
    assertStatus(await contact({ ...body, offered_start: 'x' }), 400);
    assertStatus(await contact({ ...body, instructor_employee_id: other.employeeId }), 400);
    const [foreign] = await insertRows('waiting_list_entries', [{ org_id: other.orgId, client_profile_id: (await seedStudents(other, 1))[0].clientProfileId, desired_service_id: other.serviceId, accepts_one_off: true }]);
    assertStatus(await contact({ ...body, waiting_list_entry_id: foreign.id }), 404);
    assertStatus(await contact(body), 201);
    const rows = await readRows('one_off_offer_contacts', org.orgId);
    assert.deepEqual(rows.map((row) => [row.outcome, row.created_by]), [['not_now', org.userId]]);
    const [again] = (await read()).body.slots;
    assert.equal(again.count, 0);
    assert.equal(again.candidates[0].last_contact.outcome, 'not_now');
    assert.equal((await read(org, { start_date: addDays(day, 1), end_date: addDays(day, 7) })).body.slots[0].count, 1, 'the refusal is for that day only');
  });

  it('a booked lesson takes the time and the person off the offers, and leaves the entry waiting', async () => {
    const entry = await save({ client_profile_id: students[1].clientProfileId, desired_service_id: org.serviceId, preferred_days: [weekday], accepts_one_off: true });
    assertStatus(entry, 200);
    assertStatus(await call(calendar, org, { body: { instructor_employee_id: org.employeeId, service_id: org.serviceId, datetime_start: localDateTimeToUtc(day, '08:00'), student_ids: [students[1].studentId] } }), 201);
    const { slots } = (await read()).body;
    assert.deepEqual(slots.map((slot) => `${slot.kind} ${slot.start}`), ['free 08:45', 'seat 08:00']);
    assert.doesNotMatch(JSON.stringify(slots), new RegExp(entry.body.id));
    assert.equal((await readRows('waiting_list_entries', org.orgId)).find((row) => row.id === entry.body.id).status, 'open');
  });
});
