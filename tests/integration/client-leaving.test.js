/**
 * A client who leaves the farm from a date (leave_client_from_date): lessons before the date are still
 * created, the ones after it go, their place in the weekly template and the instructor's hour are free,
 * and their waiting list entries stop. A return before the date takes it back; a later one says which
 * regular places are gone. Also a client who only comes for single lessons.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY (a local stack).
 * Run: node --test tests/integration/client-leaving.test.js
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import calendarGenerate from '../../api/calendar-generate/index.js';
import clientProfilesHandler from '../../api/client-profiles/index.js';
import lessonTemplatesHandler from '../../api/lesson-templates/index.js';
import oneOffOffersHandler from '../../api/one-off-offers/index.js';
import studentsListHandler from '../../api/students-list/index.js';
import { addDays, localDateKey, todayKey } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import {
  admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents, seedTemplates,
} from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

// Four Mondays from 2027-06-07 to 2027-06-28. The clients leave from the third.
const RANGE = { start_date: '2027-06-06', end_date: '2027-07-03' };
const LEAVES = '2027-06-21';
const BEFORE = ['2027-06-07', '2027-06-14'];
const ALL = [...BEFORE, '2027-06-21', '2027-06-28'];

describe('a client who leaves the farm', () => {
  let org;
  let students;
  before(async () => {
    org = await seedOrg('leaving');
    students = await seedStudents(org, 12);
  });

  const status = async (student, body) => {
    const result = await call(studentsListHandler, org, { method: 'PATCH', bindingData: { studentId: student.studentId }, body });
    assertStatus(result, 200);
    return result.body.status_change;
  };
  const leave = (student, from) => status(student, { is_active: false, leaving: true, effective_date: from });
  const comeBack = (student) => status(student, { is_active: true });
  const generate = async () => {
    const result = await call(calendarGenerate, org, { body: { ...RANGE, dry_run: false } });
    assertStatus(result, 200);
    assert.equal(result.body.summary.apply_errors, 0);
    return result.body;
  };
  const datesOf = async (template, student) => {
    const lessons = (await readRows('lesson_instances', org.orgId)).filter((lesson) => lesson.template_id === template.id);
    const mine = new Set((await readRows('lesson_participants', org.orgId))
      .filter((row) => !student || row.student_id === student.studentId).map((row) => row.lesson_instance_id));
    return lessons.filter((lesson) => mine.has(lesson.id)).map((lesson) => localDateKey(lesson.datetime_start)).sort();
  };
  const templateRow = async (template) => (await readRows('lesson_templates', org.orgId)).find((row) => row.id === template.id);
  const templatesOf = async (student) => (await call(lessonTemplatesHandler, org, { method: 'GET', query: { student_id: student.studentId } })).body;

  it('from a coming date, a group lesson is still created until then, and the others stay', async () => {
    const [leaver, stays] = students;
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '08:00', students: [leaver, stays] }]);
    const change = await leave(leaver, LEAVES);
    assert.equal(change.freed_place_count, 1);
    const generated = await generate();
    assert.deepEqual(await datesOf(template, leaver), BEFORE);
    assert.deepEqual(await datesOf(template, stays), ALL);
    assert.deepEqual(generated.skipped_inactive_students, [], 'somebody who left is not reported as missing from their place');
    assert.equal((await templateRow(template)).valid_until, null);
    assert.equal((await templatesOf(leaver)).length, 1, 'the place is theirs until the date');
  });

  it('a private hour is free from the date, and the lessons already created after it go', async () => {
    const [, , leaver, next] = students;
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [leaver] }]);
    await generate();
    assert.deepEqual(await datesOf(template), ALL);
    const change = await leave(leaver, LEAVES);
    assert.deepEqual([change.removed_participant_count, change.deleted_lesson_count], [2, 2]);
    assert.deepEqual(await datesOf(template), BEFORE);
    const ended = await templateRow(template);
    assert.deepEqual([ended.is_active, ended.valid_until], [true, addDays(LEAVES, -1)]);

    const created = await call(lessonTemplatesHandler, org, {
      body: {
        student_ids: [next.studentId], instructor_employee_id: org.employeeId, service_id: org.serviceId,
        day_of_week: 'monday', time_of_day: '10:00', valid_from: LEAVES,
      },
    });
    assertStatus(created, 201);

    const back = await comeBack(leaver);
    assert.deepEqual(back.lost_places.map((place) => [place.template_id, place.reason, place.time]), [[template.id, 'taken', '10:00']]);
    assert.equal((await templateRow(template)).valid_until, addDays(LEAVES, -1), 'the hour of the new student is not touched');
  });

  it('a weekly hour that moves across the date: who left is not in the moved lesson, and who returns is', async () => {
    const [stays, leaver, returns] = await seedStudents(org, 3, 'עובר');
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '14:00', students: [stays, leaver, returns] }]);
    await leave(leaver, '2027-06-23');
    await status(returns, { is_active: false, effective_date: '2027-06-14', return_date: '2027-06-22' });
    await generate();
    assert.deepEqual(await datesOf(template, leaver), [...BEFORE, '2027-06-21']);
    assert.deepEqual(await datesOf(template, returns), ['2027-06-07', '2027-06-28']);

    const moved = await call(lessonTemplatesHandler, org, {
      method: 'PUT', bindingData: { templateId: template.id }, body: { day_of_week: 'thursday', future_lessons: 'apply' },
    });
    assertStatus(moved, 200);
    const { moved_lesson_count: movedCount, removed_participant_count: removed, joined_participant_count: joined } = moved.body.future_lessons;
    assert.deepEqual([movedCount, removed, joined], [4, 1, 1]);
    assert.deepEqual(await datesOf(template, stays), ['2027-06-10', '2027-06-17', '2027-06-24', '2027-07-01']);
    assert.deepEqual(await datesOf(template, leaver), ['2027-06-10', '2027-06-17']);
    assert.deepEqual(await datesOf(template, returns), ['2027-06-10', '2027-06-24', '2027-07-01']);
  });

  it('a return before the date takes the leaving back', async () => {
    const [, , , , leaver] = students;
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '12:00', students: [leaver] }]);
    await generate();
    await admin.from('lesson_templates').update({ valid_until: '2027-12-31', metadata: { note: 'x' } }).eq('id', template.id);
    const [open, matched] = await insertRows('waiting_list_entries', [
      { org_id: org.orgId, client_profile_id: leaver.clientProfileId, desired_service_id: org.serviceId, status: 'new', accepts_one_off: false },
      { org_id: org.orgId, client_profile_id: leaver.clientProfileId, desired_service_id: org.serviceId, status: 'matched', accepts_one_off: true },
    ]);
    const entries = async () => new Map((await readRows('waiting_list_entries', org.orgId)).map((row) => [row.id, [row.status, row.accepts_one_off, row.metadata]]));

    assert.equal((await leave(leaver, LEAVES)).closed_waiting_count, 2);
    const closed = await entries();
    assert.deepEqual([closed.get(open.id).slice(0, 2), closed.get(matched.id).slice(0, 2)], [['closed', false], ['matched', false]]);

    const back = await comeBack(leaver);
    assert.deepEqual(back.lost_places, []);
    const row = await templateRow(template);
    assert.deepEqual([row.is_active, row.valid_until, row.metadata], [true, '2027-12-31', { note: 'x' }]);
    const reopened = await entries();
    assert.deepEqual([reopened.get(open.id), reopened.get(matched.id)], [['new', false, null], ['matched', true, null]]);
    await generate();
    assert.deepEqual(await datesOf(template, leaver), ALL);
  });

  it('a leaving of today can be taken back today, and one of the past cannot', async () => {
    const [, , , , , today, past] = students;
    const [todayTemplate, pastTemplate] = await seedTemplates(org, [
      { day: 'tuesday', time: '08:00', students: [today] }, { day: 'tuesday', time: '10:00', students: [past] },
    ]);
    await leave(today, todayKey());
    assert.deepEqual(await templatesOf(today), []);
    assert.deepEqual((await comeBack(today)).lost_places, []);
    assert.equal((await templateRow(todayTemplate)).valid_until, null);

    await leave(past, addDays(todayKey(), -10));
    const back = await comeBack(past);
    assert.deepEqual(back.lost_places.map((place) => [place.template_id, place.reason]), [[pastTemplate.id, 'left']]);
    assert.equal(back.added_participant_count, 0);

    // The office puts them back in the same template.
    await admin.from('lesson_templates').update({ is_active: true, valid_until: null }).eq('id', pastTemplate.id);
    assertStatus(await call(lessonTemplatesHandler, org, {
      method: 'PUT', bindingData: { templateId: pastTemplate.id }, body: { add_student_ids: [past.studentId], future_lessons: 'apply' },
    }), 200);
    assert.equal((await templatesOf(past)).length, 1);
  });

  it('two who leave a group on different days: the hour is free after the last', async () => {
    const [, , , , , , , first, second] = students;
    const [template] = await seedTemplates(org, [{ day: 'wednesday', time: '08:00', students: [first, second] }]);
    await leave(second, '2027-07-01');
    await leave(first, '2027-06-01');
    assert.equal((await templateRow(template)).valid_until, '2027-06-30');
  });

  it('a suspended student can leave, and the coming return goes', async () => {
    const student = students[9];
    const [template] = await seedTemplates(org, [{ day: 'wednesday', time: '10:00', students: [student] }]);
    await status(student, { is_active: false, return_date: '2027-06-01' });
    await leave(student, todayKey());
    const [profile] = (await readRows('client_settings_history', org.orgId))
      .filter((row) => row.client_profile_id === student.clientProfileId && row.settings_value === 'active');
    assert.equal(profile, undefined);
    assert.ok((await templateRow(template)).valid_until < todayKey());
  });

  it('a client who comes for single lessons: the booked ones go and no more are offered', async () => {
    const [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'נוי', last_name: 'מזדמנת', phone: '0501234567' }]);
    await insertRows('waiting_list_entries', [{
      org_id: org.orgId, client_profile_id: profile.id, desired_service_id: org.serviceId, status: 'open',
      preferred_days: [4], accepts_one_off: true, seeks_regular_slot: false,
    }]);
    const [lesson] = await insertRows('lesson_instances', [{
      org_id: org.orgId, instructor_employee_id: org.employeeId, service_id: org.serviceId, datetime_start: '2027-06-23T09:00:00Z',
      duration_minutes: 45, status: 'scheduled', created_source: 'one_time',
    }]);
    await insertRows('lesson_participants', [{
      org_id: org.orgId, lesson_instance_id: lesson.id, client_profile_id: profile.id, participant_status: 'scheduled',
    }]);
    const offered = async () => {
      const result = await call(oneOffOffersHandler, org, { method: 'GET', query: { start_date: '2027-06-24', end_date: '2027-06-24' } });
      assertStatus(result, 200);
      return result.body.slots.flatMap((slot) => slot.candidates.map((candidate) => candidate.client_profile_id));
    };
    assert.ok((await offered()).includes(profile.id));

    const patchClient = (body, as) => call(clientProfilesHandler, org, { method: 'PATCH', bindingData: { clientProfileId: profile.id }, body, as });
    const refused = await patchClient({ leave_from: 'מחר' });
    assert.deepEqual([refused.status, refused.body.message], [400, 'invalid_effective_date']);
    const instructor = await seedMember(org.orgId, 'member', 'member');
    assert.equal((await patchClient({ leave_from: todayKey() }, { ...instructor, orgId: org.orgId })).status, 403);

    const left = await patchClient({ leave_from: todayKey() });
    assertStatus(left, 200);
    assert.deepEqual([left.body.is_active, left.body.status_change.deleted_lesson_count, left.body.status_change.closed_waiting_count], [false, 1, 1]);
    assert.deepEqual(await offered(), []);
    assert.equal((await readRows('lesson_instances', org.orgId)).some((row) => row.id === lesson.id), false);

    const back = await patchClient({ returning: true });
    assertStatus(back, 200);
    assert.equal(back.body.is_active, true);
    assert.ok((await offered()).includes(profile.id), 'taken back on the same day');
  });
});
