/**
 * The calendar generation (api/calendar-generate and create_generated_lessons), against a local
 * Supabase stack: a month of a large farm in a safe time, one lesson per template and week however
 * often it runs and whatever moved since, a lesson with all its participants or not at all, and
 * breaks from break templates.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/calendar-generation.test.js
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import calendarGenerate from '../../api/calendar-generate/index.js';
import { localDateKey, localDateTimeToUtc, localTime } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import {
  admin, assertStatus, call, cleanup, insertRows, readRows, seedOrg, seedStudents, seedTemplates,
} from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

// Azure Static Web Apps ends an API request after 45 seconds. An idle machine needs a few.
const REQUEST_LIMIT_SECONDS = 40;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];
// Sunday 2027-06-06 to Saturday 2027-06-12, inside the month below.
const WEEK = { start_date: '2027-06-06', end_date: '2027-06-12' };
const MONTH = { start_date: '2027-06-01', end_date: '2027-07-01' };

async function generate(org, range, extra = {}) {
  const result = await call(calendarGenerate, org, { body: { ...range, dry_run: false, ...extra } });
  assertStatus(result, 200);
  return result.body;
}

async function change(table, id, values) {
  const { error } = await admin.from(table).update(values).eq('id', id);
  if (error) throw new Error(`update of ${table} failed: ${error.message}`);
}

describe('calendar generation', () => {
  it('a month of 500 templates and 500 students is created inside the time limit of a request, and once', { timeout: 180000 }, async (t) => {
    const org = await seedOrg('big', { instructors: 20 });
    const students = await seedStudents(org, 500);
    // 25 lessons a week for each instructor: five a day, an hour apart.
    await seedTemplates(org, students.map((student, index) => ({
      employeeId: org.employeeIds[index % 20],
      day: DAYS[Math.floor(index / 20) % 5],
      time: `${String(8 + Math.floor(index / 100)).padStart(2, '0')}:00`,
      students: [student],
    })));
    const [provider] = await insertRows('hmo_providers', [{ org_id: org.orgId, name: 'גורם מממן' }]);
    const [track] = await insertRows('hmo_provider_tracks', [{ org_id: org.orgId, provider_id: provider.id, service_id: org.serviceId, name: 'מסלול' }]);
    await insertRows('hmo_authorizations', students.map((student) => ({
      org_id: org.orgId, student_id: student.studentId, service_id: org.serviceId, provider_id: provider.id, provider_track_id: track.id,
      authorized_lessons: 3, valid_from: '2027-01-01', status: 'active',
      covered_customer_charge_amount: 0, covered_insurer_claim_amount: 10000,
    })));

    const timed = async (label, run) => {
      const start = Date.now();
      const body = await run();
      const seconds = (Date.now() - start) / 1000;
      t.diagnostic(`${label}: ${seconds.toFixed(1)}s`);
      assert.ok(seconds < REQUEST_LIMIT_SECONDS, `${label} took ${seconds}s`);
      return body;
    };
    const preview = await timed('preview', () => generate(org, MONTH, { dry_run: true }));
    assert.equal(preview.dry_run, true);
    const expected = preview.summary.to_insert_instances;
    assert.ok(expected >= 2000, `${expected} lessons`);
    assert.ok(preview.warnings.length > 0, 'the fourth lesson of a month is past the authorization');
    assert.equal((await readRows('lesson_instances', org.orgId, 'id')).length, 0);

    const first = await timed('first run', () => generate(org, MONTH));
    assert.equal(first.summary.applied_instances, expected);
    assert.equal(first.summary.applied_participants, expected);
    assert.equal(first.summary.apply_errors, 0);

    const second = await timed('second run', () => generate(org, MONTH));
    assert.equal(second.summary.applied_instances, 0);
    assert.equal(second.summary.skipped_existing, expected);
    assert.equal(second.summary.conflicts, 0);

    const lessons = await readRows('lesson_instances', org.orgId);
    const participants = await readRows('lesson_participants', org.orgId, 'id, lesson_instance_id');
    assert.equal(lessons.length, expected);
    assert.equal(new Set(participants.map((row) => row.lesson_instance_id)).size, expected);
    assert.ok(lessons.every((lesson) => lesson.template_occurrence_date === localDateKey(lesson.datetime_start)));
    assert.ok(lessons.every((lesson) => lesson.created_by === org.userId && lesson.created_source === 'weekly_generation'));
  });

  it('two runs at the same time create one set of lessons and breaks', async () => {
    const org = await seedOrg('race');
    const students = await seedStudents(org, 8);
    await seedTemplates(org, students.map((student, index) => ({ day: DAYS[index % 5], time: `${10 + index}:00`, students: [student] })));
    await insertRows('instructor_break_templates', [{
      org_id: org.orgId, instructor_employee_id: org.employeeId, day_of_week: 'monday', time_of_day: '08:00', duration_minutes: 30, valid_from: '2026-01-01',
    }]);
    const runs = await Promise.all([generate(org, WEEK), generate(org, WEEK), generate(org, WEEK)]);
    assert.equal(runs.reduce((sum, run) => sum + run.summary.applied_instances, 0), 8);
    assert.equal(runs.reduce((sum, run) => sum + run.summary.apply_errors, 0), 0);
    assert.equal((await readRows('lesson_instances', org.orgId)).length, 8);
    assert.equal((await readRows('lesson_participants', org.orgId)).length, 8);
    assert.equal((await readRows('instructor_breaks', org.orgId)).length, 1);
  });

  it('a lesson that moved, was cancelled, or whose template changed is not created again', async () => {
    const org = await seedOrg('move');
    const students = await seedStudents(org, 5);
    const templates = await seedTemplates(org, students.map((student, index) => ({ day: 'monday', time: `${10 + index}:00`, students: [student] })));
    await generate(org, WEEK);
    const lessonOf = async (template) => (await readRows('lesson_instances', org.orgId)).find((row) => row.template_id === template.id);

    // Moved inside the week, moved to the next week, cancelled.
    await change('lesson_instances', (await lessonOf(templates[0])).id, { datetime_start: localDateTimeToUtc('2027-06-09', '15:00') });
    await change('lesson_instances', (await lessonOf(templates[1])).id, { datetime_start: localDateTimeToUtc('2027-06-15', '15:00') });
    await change('lesson_instances', (await lessonOf(templates[2])).id, { status: 'cancelled' });
    // The template got another time, and another day.
    await change('lesson_templates', templates[3].id, { time_of_day: '18:00' });
    await change('lesson_templates', templates[4].id, { day_of_week: 'thursday' });

    const again = await generate(org, WEEK);
    assert.equal(again.summary.applied_instances, 0);
    assert.equal(again.summary.skipped_existing, 5);
    assert.equal((await readRows('lesson_instances', org.orgId)).length, 5);

    // The next week has its own five lessons, also for the template whose lesson moved into it.
    const next = await generate(org, { start_date: '2027-06-13', end_date: '2027-06-19' });
    assert.equal(next.summary.applied_instances, 5);
  });

  it('a student who cancelled another lesson at that time gets their weekly lesson', async () => {
    const org = await seedOrg('freed', { instructors: 2 });
    const students = await seedStudents(org, 2);
    await seedTemplates(org, students.map((student, index) => ({ day: 'monday', time: `${10 + index}:00`, students: [student] })));
    const statuses = ['cancelled_student', 'scheduled'];
    for (const [index, student] of students.entries()) {
      // A lesson with another instructor at the same hour; its lesson goes on for the others.
      const [lesson] = await insertRows('lesson_instances', [{
        org_id: org.orgId, service_id: org.serviceId, instructor_employee_id: org.employeeIds[1], duration_minutes: 45,
        datetime_start: localDateTimeToUtc('2027-06-07', `${10 + index}:00`), status: 'scheduled', created_source: 'one_time',
      }]);
      await insertRows('lesson_participants', [{
        org_id: org.orgId, lesson_instance_id: lesson.id, student_id: student.studentId,
        client_profile_id: student.clientProfileId, participant_status: statuses[index],
      }]);
    }
    const result = await generate(org, WEEK);
    assert.equal(result.summary.applied_instances, 1, JSON.stringify(result.conflicts));
    assert.equal(result.summary.conflicts, 1, 'a scheduled lesson at the same hour still overlaps');
    assert.deepEqual(result.applied.createdInstances.length, 1);
  });

  it('a disabled instructor or service, or a full leave day of the instructor, gets no lesson and is reported', async () => {
    const org = await seedOrg('unavailable', { instructors: 5 });
    const [works, disabled, away, halfDay, stopped] = org.employeeIds;
    const students = await seedStudents(org, 5);
    const templates = await seedTemplates(org, org.employeeIds.map((employeeId, index) => ({ day: 'monday', time: '10:00', employeeId, students: [students[index]] })));
    const templateOf = (employeeId) => templates[org.employeeIds.indexOf(employeeId)].id;
    const [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'שירות שהופסק', duration_minutes: 45, is_active: false }]);
    await change('lesson_templates', templateOf(stopped), { service_id: service.id });
    await change('Employees', disabled, { is_active: false });
    for (const [employeeId, dayPortion] of [[away, 'full_day'], [halfDay, 'first_half']]) {
      const [entry] = await insertRows('employee_leave_entries', [{
        org_id: org.orgId, employee_id: employeeId, leave_type: 'unpaid', start_date: '2027-06-07', end_date: '2027-06-07', status: 'approved',
        duration_mode: dayPortion === 'full_day' ? 'full_day' : 'half_day',
      }]);
      await insertRows('employee_leave_days', [{ org_id: org.orgId, leave_entry_id: entry.id, employee_id: employeeId, leave_date: '2027-06-07', day_portion: dayPortion, leave_type: 'unpaid' }]);
    }

    await insertRows('instructor_break_templates', [works, disabled].map((employeeId) => ({
      org_id: org.orgId, instructor_employee_id: employeeId, day_of_week: 'monday', time_of_day: '08:00', duration_minutes: 30, valid_from: '2026-01-01',
    })));

    const preview = await generate(org, WEEK, { dry_run: true });
    const applied = await generate(org, WEEK);
    for (const run of [preview, applied]) {
      assert.deepEqual(
        Object.fromEntries(run.actionable_issues.map((issue) => [issue.template_id, issue.issue_type])),
        { [templateOf(disabled)]: 'instructor_inactive', [templateOf(away)]: 'instructor_on_leave' },
      );
      // Disabling a service is a decision, so it is one line per service and not an issue to repair.
      assert.deepEqual(run.stopped_services, [{ service_id: service.id, service_name: 'שירות שהופסק', templates: 1 }]);
      assert.ok(run.actionable_issues.every((issue) => issue.retry_item && issue.student_name));
    }
    const created = async () => (await readRows('lesson_instances', org.orgId)).map((row) => row.instructor_employee_id).sort();
    assert.deepEqual(await created(), [works, halfDay].sort());

    assert.deepEqual((await readRows('instructor_breaks', org.orgId)).map((row) => row.instructor_employee_id), [works]);

    // Next week the leave is over; the disabled instructor and service still get nothing.
    const next = await generate(org, { start_date: '2027-06-13', end_date: '2027-06-19' });
    assert.deepEqual([next.summary.applied_instances, next.summary.conflicts], [3, 1]);
  });

  it('a lesson whose participants cannot be saved is not created, is reported, and a retry completes it', async () => {
    const org = await seedOrg('atomic');
    const [first, second, third] = await seedStudents(org, 3);
    const [group, single] = await seedTemplates(org, [
      { day: 'monday', time: '10:00', students: [first, second] },
      { day: 'monday', time: '11:00', students: [third] },
    ]);
    const { data: planned } = await admin.from('lesson_templates').select('id, updated_at').eq('org_id', org.orgId);
    const updatedAt = new Map(planned.map((row) => [row.id, row.updated_at]));
    const lesson = (template, time, participants) => ({
      template_id: template.id, template_updated_at: updatedAt.get(template.id), occurrence_date: '2027-06-07',
      datetime_start: localDateTimeToUtc('2027-06-07', time), duration_minutes: 45,
      instructor_employee_id: org.employeeId, service_id: org.serviceId, metadata: {}, participants,
    });
    const asParticipant = (student) => ({ student_id: student.studentId, client_profile_id: student.clientProfileId });
    const { data: outcomes, error } = await admin.rpc('create_generated_lessons', {
      p_org_id: org.orgId,
      // The second participant names a client that does not exist.
      p_lessons: [
        lesson(group, '10:00', [asParticipant(first), { ...asParticipant(second), client_profile_id: crypto.randomUUID() }]),
        lesson(single, '11:00', [asParticipant(third)]),
      ],
      p_actor_user_id: org.userId,
    });
    assert.equal(error, null);
    assert.deepEqual(outcomes.map((entry) => entry.outcome), ['failed', 'created']);
    assert.equal(outcomes[0].step, 'participants');
    assert.equal((await readRows('lesson_instances', org.orgId)).length, 1);
    assert.equal((await readRows('lesson_participants', org.orgId)).length, 1);

    const retry = await generate(org, WEEK, { retry_items: [{ template_id: group.id, target_date: '2027-06-07' }] });
    assert.equal(retry.request_mode, 'retry_failed');
    assert.equal(retry.summary.applied_instances, 1);
    assert.equal(retry.summary.applied_participants, 2);
  });

  it('a plan made before the template changed, or before a client was suspended, is not written', async () => {
    const org = await seedOrg('stale');
    const [student] = await seedStudents(org, 1);
    const [template] = await seedTemplates(org, [{ day: 'monday', time: '10:00', students: [student] }]);
    const run = async (updatedAt) => {
      const { data, error } = await admin.rpc('create_generated_lessons', {
        p_org_id: org.orgId,
        p_lessons: [{
          template_id: template.id, template_updated_at: updatedAt, occurrence_date: '2027-06-07',
          datetime_start: localDateTimeToUtc('2027-06-07', '10:00'), duration_minutes: 45,
          instructor_employee_id: org.employeeId, service_id: org.serviceId, metadata: {},
          participants: [{ student_id: student.studentId, client_profile_id: student.clientProfileId }],
        }],
        p_actor_user_id: org.userId,
      });
      if (error) throw error;
      return data[0].outcome;
    };
    assert.equal(await run('2020-01-01T00:00:00Z'), 'changed');
    const { error } = await admin.rpc('set_client_profile_status', {
      p_org_id: org.orgId, p_client_profile_id: student.clientProfileId, p_status: 'inactive', p_effective_date: '2027-01-01',
      p_return_date: null, p_notes: null, p_actor_user_id: org.userId,
    });
    assert.equal(error, null);
    assert.equal(await run(template.updated_at), 'changed');
    assert.equal((await readRows('lesson_instances', org.orgId)).length, 0);
  });

  it('breaks are created also with no lesson templates, once a week, and a moved break is not repeated', async () => {
    const org = await seedOrg('breaks');
    const [template] = await insertRows('instructor_break_templates', [{
      org_id: org.orgId, instructor_employee_id: org.employeeId, day_of_week: 'monday', time_of_day: '12:00', duration_minutes: 30, valid_from: '2026-01-01',
    }]);
    const preview = await generate(org, WEEK, { dry_run: true });
    assert.equal(preview.summary.to_insert_breaks, 1);
    assert.equal((await readRows('instructor_breaks', org.orgId)).length, 0);

    const chosen = await generate(org, WEEK, { retry_items: [{ template_id: crypto.randomUUID(), target_date: WEEK.start_date }] });
    assert.equal(chosen.summary.applied_breaks, 0, 'a run of chosen lessons creates only them');
    assert.equal((await generate(org, WEEK)).summary.applied_breaks, 1);
    const [row] = await readRows('instructor_breaks', org.orgId);
    assert.equal(localTime(row.datetime_start), '12:00');
    assert.equal(row.template_occurrence_date, '2027-06-07');

    await change('instructor_breaks', row.id, { datetime_start: localDateTimeToUtc('2027-06-08', '13:00') });
    await change('instructor_break_templates', template.id, { time_of_day: '14:00' });
    assert.equal((await generate(org, WEEK)).summary.applied_breaks, 0);
    assert.equal((await readRows('instructor_breaks', org.orgId)).length, 1);
  });
});
