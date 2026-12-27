/**
 * The return of a suspended student against a local Supabase stack (set_client_profile_status
 * through the students-list PATCH): the student goes back to the lessons of their regular place on
 * the dates that became active, a lesson they cannot join is returned in `conflicts`, and a date
 * with no lesson in `missing_template_dates`, so the office can find another time.
 *
 * The week of the return is Sunday 2027-02-14 to Saturday 2027-02-20 (winter time, UTC+2).
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/students-return.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import studentsListHandler from '../../api/students-list/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

after(() => cleanupTestOrgs(cleanup));

let org;
let instructor;
let privateService;
let groupService;

async function seedStudent(lastName) {
  const [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'תלמיד', last_name: lastName }]);
  const [student] = await insertRows('students', [{ org_id: org.orgId, client_profile_id: profile.id }]);
  return { studentId: student.id, profileId: profile.id };
}

async function seedTemplate(student, dayOfWeek, timeOfDay, serviceId = groupService.id) {
  const [template] = await insertRows('lesson_templates', [{
    org_id: org.orgId, instructor_employee_id: instructor.id, service_id: serviceId,
    day_of_week: dayOfWeek, time_of_day: timeOfDay, duration_minutes: 45, valid_from: '2027-01-01', is_active: true,
  }]);
  await insertRows('lesson_template_participants', [{ org_id: org.orgId, template_id: template.id, student_id: student.studentId }]);
  return template;
}

async function seedLesson({ date, time, template = null, serviceId = groupService.id, employeeId = instructor.id, students = [] }) {
  const [lesson] = await insertRows('lesson_instances', [{
    org_id: org.orgId, template_id: template?.id || null, datetime_start: `${date}T${time}:00+02:00`, duration_minutes: 45,
    status: 'scheduled', instructor_employee_id: employeeId, service_id: serviceId,
    created_source: template ? 'weekly_generation' : 'one_time',
  }]);
  if (students.length) {
    await insertRows('lesson_participants', students.map((student) => ({
      org_id: org.orgId, lesson_instance_id: lesson.id, client_profile_id: student.profileId,
      student_id: student.studentId, participant_status: 'scheduled',
    })));
  }
  return lesson;
}

async function patch(student, body) {
  const result = await call(studentsListHandler, org, 'PATCH', { body, params: { studentId: student.studentId } });
  assert.equal(result.status, 200, explain(result));
  return result.body.status_change;
}

before(async () => {
  org = await seedOrg('students-return');
  [instructor] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'רון', last_name: 'מדריך', employee_id: crypto.randomUUID() }]);
  [privateService, groupService] = await insertRows('Services', [
    { org_id: org.orgId, name: 'פרטי', duration_minutes: 45 },
    { org_id: org.orgId, name: 'קבוצה', duration_minutes: 45 },
  ]);
  await insertRows('instructor_service_capabilities', [
    { org_id: org.orgId, employee_id: instructor.id, service_id: privateService.id, max_students: 1 },
    { org_id: org.orgId, employee_id: instructor.id, service_id: groupService.id, max_students: 4 },
  ]);
});

describe('a return from a suspension', () => {
  it('joins the free lesson, and reports the full, the overlapping and the missing ones', async () => {
    const student = await seedStudent('חוזר');
    const other = await seedStudent('אחר');
    const full = await seedTemplate(student, 'monday', '09:00', privateService.id);
    const overlapping = await seedTemplate(student, 'tuesday', '09:00');
    const free = await seedTemplate(student, 'wednesday', '09:00');
    const busy = await seedTemplate(student, 'thursday', '09:00');
    const missing = await seedTemplate(student, 'friday', '09:00');
    const taken = await seedTemplate(student, 'friday', '12:00');
    const suspension = await patch(student, { is_active: false, effective_date: '2027-01-31' });
    assert.deepEqual([suspension.conflicts, suspension.missing_template_dates], [[], []]);

    const fullLesson = await seedLesson({ date: '2027-02-15', time: '09:00', template: full, serviceId: privateService.id, students: [other] });
    const overlappingLesson = await seedLesson({ date: '2027-02-16', time: '09:00', template: overlapping, students: [other] });
    const ownLesson = await seedLesson({ date: '2027-02-16', time: '09:30', students: [student] });
    const freeLesson = await seedLesson({ date: '2027-02-17', time: '09:00', template: free, students: [other] });
    await seedLesson({ date: '2027-02-18', time: '09:15', students: [other] });
    const [secondInstructor] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'ליה', last_name: 'מדריכה', employee_id: crypto.randomUUID() }]);
    await seedLesson({ date: '2027-02-19', time: '12:30', employeeId: secondInstructor.id, students: [student] });

    const change = await patch(student, { is_active: true, effective_date: '2027-02-15' });
    assert.equal(change.added_participant_count, 1);
    const joined = await rowsOf('lesson_participants', org.orgId, { lesson_instance_id: freeLesson.id, student_id: student.studentId });
    assert.deepEqual(joined.map((row) => [row.client_profile_id, row.participant_status]), [[student.profileId, 'scheduled']]);

    assert.deepEqual(change.conflicts, [
      {
        reason: 'group_full', lesson_instance_id: fullLesson.id, template_id: full.id, date: '2027-02-15', time: '09:00',
        duration_minutes: 45, service_id: privateService.id, service_name: 'פרטי', instructor_employee_id: instructor.id,
        instructor_name: 'רון מדריך', participant_count: 1, max_students: 1, overlapping_lesson_instance_id: null,
      },
      {
        reason: 'student_overlap', lesson_instance_id: overlappingLesson.id, template_id: overlapping.id, date: '2027-02-16', time: '09:00',
        duration_minutes: 45, service_id: groupService.id, service_name: 'קבוצה', instructor_employee_id: instructor.id,
        instructor_name: 'רון מדריך', participant_count: 1, max_students: 4, overlapping_lesson_instance_id: ownLesson.id,
      },
    ]);
    assert.deepEqual(
      change.missing_template_dates.map((row) => [row.reason, row.template_id, row.date, row.time]),
      [
        ['instructor_busy', busy.id, '2027-02-18', '09:00'],
        ['not_generated', missing.id, '2027-02-19', '09:00'],
        ['student_busy', taken.id, '2027-02-19', '12:00'],
      ],
    );
    assert.equal((await rowsOf('lesson_participants', org.orgId, { lesson_instance_id: fullLesson.id })).length, 1);

    const again = await patch(student, { is_active: true, effective_date: '2027-02-15' });
    assert.equal(again.added_participant_count, 0, 'the dates were active already');
    assert.deepEqual([again.conflicts, again.missing_template_dates], [[], []]);
  });

  it('a return date that moves earlier brings back the lessons in between', async () => {
    const student = await seedStudent('מקדים');
    const other = await seedStudent('מקדים-אחר');
    const template = await seedTemplate(student, 'monday', '15:00');
    const inside = await seedLesson({ date: '2027-02-15', time: '15:00', template, students: [student, other] });
    const between = await seedLesson({ date: '2027-02-22', time: '15:00', template, students: [student, other] });
    const first = await patch(student, { is_active: false, effective_date: '2027-02-14', return_date: '2027-03-01' });
    assert.equal(first.removed_participant_count, 2);

    const moved = await patch(student, { is_active: false, effective_date: '2027-02-14', return_date: '2027-02-21' });
    assert.equal(moved.added_participant_count, 1);
    const place = (lesson) => rowsOf('lesson_participants', org.orgId, { lesson_instance_id: lesson.id, student_id: student.studentId });
    assert.equal((await place(between)).length, 1);
    assert.equal((await place(inside)).length, 0);
  });

  it('a lesson moved inside its week and a date cancelled in the template are not missing', async () => {
    const student = await seedStudent('מוזז');
    const other = await seedStudent('מוזז-אחר');
    const movedTemplate = await seedTemplate(student, 'monday', '17:00');
    const cancelledTemplate = await seedTemplate(student, 'tuesday', '17:00');
    await patch(student, { is_active: false, effective_date: '2027-01-31' });
    await seedLesson({ date: '2027-02-18', time: '17:00', template: movedTemplate, students: [other] });
    await insertRows('lesson_template_overrides', [{
      org_id: org.orgId, template_id: cancelledTemplate.id, target_date: '2027-02-16', override_type: 'cancel',
    }]);
    const change = await patch(student, { is_active: true, effective_date: '2027-02-14' });
    assert.equal(change.added_participant_count, 1);
    // 2027-02-22 is in a week that already has a generated lesson (the test before this one).
    assert.deepEqual(change.missing_template_dates.filter((row) => row.date < '2027-02-21'), []);
  });
});
