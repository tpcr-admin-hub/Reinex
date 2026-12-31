/**
 * Changes of a weekly template (api/lesson-templates and save_lesson_template), against a local
 * Supabase stack: the user is asked what to do with the lessons already generated and nothing is
 * written before the answer; marked and documented lessons stay; a student who joins enters the open
 * lessons that have room; an assignment from the waiting list
 * is saved whole or not at all; one instructor has no two active templates at the same time.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/template-changes.test.js
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import calendarHandler from '../../api/calendar/index.js';
import calendarGenerate from '../../api/calendar-generate/index.js';
import lessonTemplatesHandler from '../../api/lesson-templates/index.js';
import { localDateKey, localTime } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import {
  admin, assertStatus, call, cleanup, insertRows, readRows, seedOrg, seedStudents, seedTemplates,
} from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

// Four Mondays from 2027-06-07 to 2027-06-28.
const RANGE = { start_date: '2027-06-06', end_date: '2027-07-03' };

async function generate(org) {
  const result = await call(calendarGenerate, org, { body: { ...RANGE, dry_run: false } });
  assertStatus(result, 200);
  assert.equal(result.body.summary.apply_errors, 0);
  return result.body;
}

const save = (org, template, body, method = 'PUT') => call(lessonTemplatesHandler, org, {
  method, bindingData: { templateId: template.id }, body,
});

async function change(table, id, values) {
  const { error } = await admin.from(table).update(values).eq('id', id);
  if (error) throw new Error(`update of ${table} failed: ${error.message}`);
}

/** The lessons of a template by date, each with its participants. */
async function lessonsOf(org, template) {
  const [lessons, participants] = [await readRows('lesson_instances', org.orgId), await readRows('lesson_participants', org.orgId)];
  return lessons
    .filter((lesson) => lesson.template_id === template.id)
    .sort((left, right) => left.datetime_start.localeCompare(right.datetime_start))
    .map((lesson) => ({
      ...lesson,
      slot: `${localDateKey(lesson.datetime_start)} ${localTime(lesson.datetime_start)}`,
      participants: participants.filter((row) => row.lesson_instance_id === lesson.id),
    }));
}

async function document(org, participant) {
  const [form] = await insertRows('forms', [{ org_id: org.orgId, name: 'דוח', form_schema: { fields: [] }, form_usage: 'session_report' }]);
  await insertRows('form_submissions', [{
    org_id: org.orgId, form_id: form.id, client_profile_id: participant.client_profile_id, student_id: participant.student_id,
    lesson_participant_id: participant.id, answers: {}, otp_metadata: {},
  }]);
}

describe('changing a weekly template with generated lessons', () => {
  let org;
  let students;
  before(async () => {
    org = await seedOrg('change', { instructors: 2 });
    students = await seedStudents(org, 12);
  });

  it('ending a template asks first, and then removes the open lessons and keeps the marked and documented ones', async () => {
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '08:00', students: [students[0]] }]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    assert.equal(generated.length, 4);
    await document(org, generated[0].participants[0]);
    await change('lesson_participants', generated[1].participants[0].id, { participant_status: 'attended' });

    const asked = await save(org, template, {}, 'DELETE');
    assertStatus(asked, 409);
    assert.equal(asked.body.message, 'future_lessons_choice_required');
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 2, kept_lesson_count: 2 });
    assert.equal((await readRows('lesson_templates', org.orgId)).find((row) => row.id === template.id).is_active, true);
    assert.equal((await lessonsOf(org, template)).length, 4);

    const done = await save(org, template, { future_lessons: 'apply' }, 'DELETE');
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.deleted_lesson_count, 2);
    assert.deepEqual((await lessonsOf(org, template)).map((lesson) => lesson.id), [generated[0].id, generated[1].id]);
    assert.equal((await readRows('lesson_templates', org.orgId)).find((row) => row.id === template.id).is_active, false);
  });

  it('"keep" ends the template and leaves its lessons', async () => {
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '09:00', students: [students[1]] }]);
    await generate(org);
    assertStatus(await save(org, template, { future_lessons: 'keep' }, 'DELETE'), 200);
    assert.equal((await lessonsOf(org, template)).length, 4);
  });

  it('a student who leaves the template leaves its open lessons; the others stay in them', async () => {
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [students[2], students[3]] }]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    const leaving = generated[0].participants.find((row) => row.student_id === students[2].studentId);
    await change('lesson_participants', leaving.id, { participant_status: 'no_show' });

    const asked = await save(org, template, { remove_student_ids: [students[2].studentId] });
    assertStatus(asked, 409);
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 3, kept_lesson_count: 1 });
    const done = await save(org, template, { remove_student_ids: [students[2].studentId], future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.removed_participant_count, 3);
    assert.equal(done.body.future_lessons.deleted_lesson_count, 0);
    assert.deepEqual(done.body.participants.map((row) => row.student_id), [students[3].studentId]);
    assert.deepEqual((await lessonsOf(org, template)).map((lesson) => lesson.participants.length), [2, 1, 1, 1]);
  });

  it('a new day, time and instructor move the lessons inside their week, except what was moved, marked or has no room', async () => {
    const [template, other] = await seedTemplates(org, [
      { day: 'monday', time: '11:00', students: [students[4]] },
      { day: 'wednesday', time: '15:30', students: [students[5]], employeeId: org.employeeIds[1] },
    ]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    // The first is marked, the second was moved by hand, and the third week's new place is taken.
    await change('lesson_participants', generated[0].participants[0].id, { participant_status: 'attended' });
    await change('lesson_instances', generated[1].id, { datetime_start: '2027-06-15T09:00:00Z' });
    const others = await lessonsOf(org, other);
    await Promise.all([others[0], others[1], others[3]].map((lesson) => change('lesson_instances', lesson.id, { status: 'cancelled' })));
    await change('lesson_templates', other.id, { is_active: false });

    const body = { day_of_week: 'wednesday', time_of_day: '15:15', instructor_employee_id: org.employeeIds[1] };
    const asked = await save(org, template, body);
    assertStatus(asked, 409);
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 2, kept_lesson_count: 1 });

    const done = await save(org, template, { ...body, future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.moved_lesson_count, 1);
    assert.deepEqual(done.body.future_lessons.unmoved.map((row) => row.lesson_instance_id), [generated[2].id]);
    const byId = new Map((await lessonsOf(org, template)).map((lesson) => [lesson.id, lesson]));
    assert.equal(byId.get(generated[0].id).slot, '2027-06-07 11:00');
    assert.equal(byId.get(generated[1].id).slot, '2027-06-15 12:00');
    assert.equal(byId.get(generated[2].id).slot, '2027-06-21 11:00');
    assert.equal(byId.get(generated[3].id).slot, '2027-06-30 15:15');
    assert.equal(byId.get(generated[3].id).instructor_employee_id, org.employeeIds[1]);

    // And the next generation adds nothing to these weeks.
    await generate(org);
    assert.equal((await lessonsOf(org, template)).length, 4);
  });

  it('a change that touches no generated lesson is saved without a question', async () => {
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '12:00', students: [students[6]] }]);
    assertStatus(await save(org, template, { time_of_day: '12:15' }), 200);
    assertStatus(await save(org, template, { valid_until: '2027-12-31' }), 200);
    assertStatus(await save(org, template, { add_student_ids: [students[7].studentId] }), 200);
    assertStatus(await save(org, template, { future_lessons: 'maybe', time_of_day: '12:30' }), 400);
  });
});

describe('a student who joins a template with generated lessons', () => {
  const studentsIn = (lessons) => lessons.map((lesson) => lesson.participants.map((row) => row.student_id));
  const templateStudents = async (org, template) => (await readRows('lesson_template_participants', org.orgId))
    .filter((row) => row.template_id === template.id).map((row) => row.student_id);
  const suspend = async (org, student, status, date) => {
    const { data, error } = await admin.rpc('set_client_profile_status', {
      p_org_id: org.orgId, p_client_profile_id: student.clientProfileId, p_status: status, p_effective_date: date,
      p_return_date: null, p_notes: null, p_actor_user_id: org.userId,
    });
    if (error) throw error;
    return data;
  };

  it('is asked about, and enters the open lessons only by "apply"', async () => {
    const org = await seedOrg('join');
    const [first, kept, applied] = await seedStudents(org, 3);
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [first] }]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    // The first is marked, the second was moved by hand, the third is open and the fourth is cancelled.
    await change('lesson_participants', generated[0].participants[0].id, { participant_status: 'attended' });
    await change('lesson_instances', generated[1].id, { datetime_start: '2027-06-15T09:00:00Z' });
    await change('lesson_instances', generated[3].id, { status: 'cancelled' });

    const asked = await save(org, template, { add_student_ids: [kept.studentId] });
    assertStatus(asked, 409);
    assert.equal(asked.body.message, 'future_lessons_choice_required');
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 1, kept_lesson_count: 2 });
    assert.deepEqual(await templateStudents(org, template), [first.studentId]);

    assertStatus(await save(org, template, { add_student_ids: [kept.studentId], future_lessons: 'keep' }), 200);
    assert.ok((await templateStudents(org, template)).includes(kept.studentId));
    assert.ok(studentsIn(await lessonsOf(org, template)).every((ids) => !ids.includes(kept.studentId)));

    const done = await save(org, template, { add_student_ids: [applied.studentId], future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.joined_participant_count, 1);
    assert.deepEqual(done.body.future_lessons.not_joined, []);
    const joined = (await lessonsOf(org, template)).filter((lesson) => studentsIn([lesson])[0].includes(applied.studentId));
    assert.deepEqual(joined.map((lesson) => lesson.id), [generated[2].id]);
    assert.equal(joined[0].participants.find((row) => row.student_id === applied.studentId).participant_status, 'scheduled');
  });

  it('is not put in a lesson that is full, overlaps, or is on a suspended date, and each one is reported', async () => {
    const org = await seedOrg('skip', { instructors: 2 });
    const [first, joining, partly, ...fillers] = await seedStudents(org, 5);
    const { error } = await admin.from('instructor_service_capabilities').update({ max_students: 3 }).eq('org_id', org.orgId);
    assert.ifError(error);
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [first] }]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    const participant = (lesson, student) => ({
      org_id: org.orgId, lesson_instance_id: lesson.id, client_profile_id: student.clientProfileId, student_id: student.studentId, participant_status: 'scheduled',
    });
    await insertRows('lesson_participants', [participant(generated[0], partly), ...fillers.map((student) => participant(generated[1], student))]);
    const [elsewhere] = await insertRows('lesson_instances', [{
      org_id: org.orgId, datetime_start: generated[2].datetime_start, duration_minutes: 45, instructor_employee_id: org.employeeIds[1],
      service_id: org.serviceId, status: 'scheduled', created_source: 'one_time',
    }]);
    await insertRows('lesson_participants', [participant(elsewhere, joining)]);
    await suspend(org, joining, 'inactive', '2027-06-28');

    const body = { add_student_ids: [joining.studentId, partly.studentId] };
    const asked = await save(org, template, body);
    assertStatus(asked, 409);
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 4, kept_lesson_count: 0 });
    const done = await save(org, template, { ...body, future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.joined_participant_count, 3);
    const reasons = new Map(done.body.future_lessons.not_joined.map((row) => [
      `${generated.findIndex((lesson) => lesson.id === row.lesson_instance_id)} ${row.student_id}`, row.reason,
    ]));
    assert.deepEqual(reasons, new Map([
      [`0 ${partly.studentId}`, 'already_participant'],
      [`1 ${joining.studentId}`, 'group_full'],
      [`1 ${partly.studentId}`, 'group_full'],
      [`2 ${joining.studentId}`, 'student_overlap'],
      [`3 ${joining.studentId}`, 'client_suspended'],
    ]));
    assert.deepEqual((await lessonsOf(org, template)).map((lesson) => lesson.participants.length), [3, 3, 2, 2]);

    // The return from the suspension enters the lesson the assignment skipped, and only that one.
    const back = await suspend(org, joining, 'active', '2027-06-28');
    assert.equal(back.added_participant_count, 1);
    assert.deepEqual([back.conflicts, back.missing_template_dates], [[], []]);
    assert.ok(studentsIn(await lessonsOf(org, template))[3].includes(joining.studentId));
  });

  it('enters a lesson at the place of an exception of the template, and a lesson the same change moved', async () => {
    const org = await seedOrg('exception');
    const [first, second, third] = await seedStudents(org, 3);
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [first] }]);
    await insertRows('lesson_template_overrides', [{
      org_id: org.orgId, template_id: template.id, target_date: '2027-06-14', override_type: 'modify', new_time_of_day: '17:00',
    }]);
    await generate(org);
    const done = await save(org, template, { add_student_ids: [second.studentId], future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.equal(done.body.future_lessons.joined_participant_count, 4);

    const moved = await save(org, template, { time_of_day: '12:00', add_student_ids: [third.studentId], future_lessons: 'apply' });
    assertStatus(moved, 200);
    assert.equal(moved.body.future_lessons.moved_lesson_count, 3);
    assert.equal(moved.body.future_lessons.joined_participant_count, 4);
    const lessons = await lessonsOf(org, template);
    assert.deepEqual(lessons.map((lesson) => lesson.slot.slice(11)), ['12:00', '17:00', '12:00', '12:00']);
    assert.ok(lessons.every((lesson) => lesson.participants.length === 3));
  });

  it('a return from a suspension does not report a week whose lesson was moved to another week', async () => {
    const org = await seedOrg('return');
    const [returning, other] = await seedStudents(org, 2);
    // The second template keeps every week a generated one.
    const [template] = await seedTemplates(org, [
      { day: 'monday', time: '10:00', students: [returning, other] },
      { day: 'thursday', time: '10:00', students: [other] },
    ]);
    await generate(org);
    const generated = await lessonsOf(org, template);
    await change('lesson_instances', generated[1].id, { datetime_start: '2027-06-22T09:00:00Z' });
    await suspend(org, returning, 'inactive', '2027-06-01');
    const back = await suspend(org, returning, 'active', '2027-06-01');
    assert.equal(back.added_participant_count, 4);
    assert.deepEqual([back.conflicts, back.missing_template_dates], [[], []]);
  });
});

describe('assigning from the waiting list', () => {
  let org;
  let template;
  before(async () => {
    org = await seedOrg('waiting', { instructors: 2 });
    const [student] = await seedStudents(org, 1);
    [template] = await seedTemplates(org, [{ day: 'monday', time: '08:00', students: [student] }]);
  });

  /** A suspended client who is not a student yet, waiting for the service. */
  async function seedWaiting() {
    const [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'לקוח', last_name: 'ממתין', onboarding_status: 'pending_forms' }]);
    const { error } = await admin.rpc('set_client_profile_status', {
      p_org_id: org.orgId, p_client_profile_id: profile.id, p_status: 'inactive', p_effective_date: '2026-01-01',
      p_return_date: null, p_notes: null, p_actor_user_id: org.userId,
    });
    if (error) throw error;
    const [entry] = await insertRows('waiting_list_entries', [{
      org_id: org.orgId, client_profile_id: profile.id, desired_service_id: org.serviceId, status: 'open',
    }]);
    return { profile, entry };
  }

  const state = async ({ profile, entry }) => {
    const student = (await readRows('students', org.orgId)).find((row) => row.client_profile_id === profile.id) || null;
    const { data: status } = await admin.from('client_status_today').select('is_active').eq('org_id', org.orgId).eq('client_profile_id', profile.id).single();
    return {
      student: Boolean(student),
      active: status.is_active,
      entry: (await readRows('waiting_list_entries', org.orgId)).find((row) => row.id === entry.id).status,
      templates: student
        ? (await readRows('lesson_template_participants', org.orgId)).filter((row) => row.student_id === student.id).map((row) => row.template_id)
        : [],
    };
  };
  const untouched = { student: false, active: false, entry: 'open', templates: [] };

  it('a refused assignment leaves no student, no activation and an open entry', async () => {
    const waiting = await seedWaiting();
    const [taken] = await seedTemplates(org, [{ day: 'monday', time: '09:00', students: [] }]);
    const conflict = await save(org, template, { waiting_list_entry_id: waiting.entry.id, time_of_day: '09:00' });
    assertStatus(conflict, 409);
    assert.deepEqual(conflict.body.conflicting_template_ids, [taken.id]);
    assert.deepEqual(await state(waiting), untouched);

    const created = await call(lessonTemplatesHandler, org, {
      body: {
        waiting_list_entry_id: waiting.entry.id, instructor_employee_id: org.employeeId, service_id: org.serviceId,
        day_of_week: 'monday', time_of_day: '09:00', valid_from: '2027-01-01',
      },
    });
    assertStatus(created, 409);
    assert.deepEqual(await state(waiting), untouched);
  });

  it('a failure inside the save undoes all of it', async () => {
    const waiting = await seedWaiting();
    const before = await readRows('lesson_templates', org.orgId);
    const { error } = await admin.rpc('save_lesson_template', {
      p_org_id: org.orgId, p_template_id: null,
      // The slot of the first template: refused by the trigger after the student was created.
      p_template: {
        instructor_employee_id: org.employeeId, service_id: org.serviceId, day_of_week: 'monday', time_of_day: '08:15',
        duration_minutes: 45, valid_from: '2027-01-01',
      },
      p_add_student_ids: [], p_remove_student_ids: [], p_enrollment: { waiting_list_entry_id: waiting.entry.id },
      p_future_lessons: null, p_actor_user_id: org.userId,
    });
    assert.equal(error?.code, '23P01');
    assert.deepEqual(await state(waiting), untouched);
    assert.equal((await readRows('lesson_templates', org.orgId)).length, before.length);
  });

  it('an assignment to a template, and to a new one, makes an active student and closes the entry', async () => {
    const first = await seedWaiting();
    const assigned = await save(org, template, { waiting_list_entry_id: first.entry.id });
    assertStatus(assigned, 200);
    assert.deepEqual(await state(first), { student: true, active: true, entry: 'matched', templates: [template.id] });
    assertStatus(await save(org, template, { waiting_list_entry_id: first.entry.id }), 409);

    const second = await seedWaiting();
    const created = await call(lessonTemplatesHandler, org, {
      body: {
        waiting_list_entry_id: second.entry.id, instructor_employee_id: org.employeeIds[1], service_id: org.serviceId,
        day_of_week: 'monday', time_of_day: '09:00', valid_from: '2027-01-01',
      },
    });
    assertStatus(created, 201);
    assert.deepEqual(created.body.waiting_list_match, {
      waiting_list_entry_id: second.entry.id, student_created: true, student_reactivated: true,
    });
    assert.deepEqual(await state(second), { student: true, active: true, entry: 'matched', templates: [created.body.id] });
  });

  it('an assignment to a template with generated lessons asks first and writes nothing before the answer', async () => {
    const [student] = await seedStudents(org, 1);
    const [generatedTemplate] = await seedTemplates(org, [{ day: 'thursday', time: '08:00', students: [student] }]);
    await generate(org);
    const waiting = await seedWaiting();
    const asked = await save(org, generatedTemplate, { waiting_list_entry_id: waiting.entry.id });
    assertStatus(asked, 409);
    assert.deepEqual(asked.body.future_lessons, { affected_lesson_count: 4, kept_lesson_count: 0 });
    assert.deepEqual(await state(waiting), untouched);

    const done = await save(org, generatedTemplate, { waiting_list_entry_id: waiting.entry.id, future_lessons: 'apply' });
    assertStatus(done, 200);
    assert.deepEqual(await state(waiting), { student: true, active: true, entry: 'matched', templates: [generatedTemplate.id] });
    const lessons = await lessonsOf(org, generatedTemplate);
    assert.ok(lessons.length === 4 && lessons.every((lesson) => lesson.participants.some((row) => row.client_profile_id === waiting.profile.id && row.student_id)));
  });

  it('the audit names what changed and holds no personal details', async () => {
    const rows = (await readRows('audit_log', org.orgId)).filter((row) => /waiting_list/.test(row.event_type));
    assert.ok(rows.length >= 4, `${rows.length} rows`);
    assert.ok(rows.every((row) => !JSON.stringify(row).includes('ממתין')));
    assert.ok(rows.every((row) => row.details.changed_fields.length > 0));
  });
});

describe('one instructor, one template at a time', () => {
  it('two requests for the same time create one template', async () => {
    const org = await seedOrg('slot');
    const students = await seedStudents(org, 2);
    const results = await Promise.all(students.map((student, index) => call(lessonTemplatesHandler, org, {
      body: {
        student_ids: [student.studentId], instructor_employee_id: org.employeeId, service_id: org.serviceId,
        day_of_week: 'tuesday', time_of_day: index === 0 ? '10:00' : '10:30', valid_from: '2027-01-01',
      },
    })));
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    assert.equal(results.find((result) => result.status === 409).body.message, 'instructor_template_time_conflict');
    assert.equal((await readRows('lesson_templates', org.orgId)).length, 1);
  });
});

describe('an instructor who was disabled', () => {
  let org;
  let students;
  before(async () => {
    org = await seedOrg('disabled', { instructors: 2 });
    students = await seedStudents(org, 2);
  });

  it('keeps the lessons they have, and nothing is given to them any more', async () => {
    const [own, other] = await seedTemplates(org, [
      { day: 'monday', time: '08:00', students: [students[0]], employeeId: org.employeeIds[1] },
      { day: 'monday', time: '08:00', students: [students[1]] },
    ]);
    await generate(org);
    await change('Employees', org.employeeIds[1], { is_active: false });
    const listed = await call(lessonTemplatesHandler, org, { method: 'GET' });
    assert.deepEqual([own, other].map((mine) => listed.body.find((row) => row.id === mine.id).instructor.is_active), [false, true], 'its card says so');
    const [ownLesson] = await lessonsOf(org, own);
    const [otherLesson] = await lessonsOf(org, other);
    const toDisabled = { instructor_employee_id: org.employeeIds[1] };

    const template = await save(org, other, { ...toDisabled, time_of_day: '12:00', future_lessons: 'keep' });
    assert.deepEqual([template.status, template.body.message], [409, 'instructor_not_active']);
    const moved = { ...toDisabled, datetime_start: otherLesson.datetime_start.replace(/T\d\d/, 'T12') };
    for (const metadata of [{}, { scheduling_override: { reason: 'סיבה', code: 'other' } }]) {
      const lesson = await call(calendarHandler, org, { method: 'PUT', body: { id: otherLesson.id, version: otherLesson.version, ...moved, metadata } });
      assert.deepEqual([lesson.status, lesson.body.message], [409, 'instructor_not_active']);
    }

    const handedOver = await call(calendarHandler, org, {
      method: 'PUT',
      body: { id: ownLesson.id, version: ownLesson.version, instructor_employee_id: org.employeeIds[0], datetime_start: ownLesson.datetime_start.replace(/T\d\d/, 'T12') },
    });
    assertStatus(handedOver, 200);
  });
});
