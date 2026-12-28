/**
 * Taking out a participant who was added to a lesson by mistake (PATCH /api/lesson-instances,
 * remove-participant), against a local Supabase stack: who may, what refuses it, and what is left.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import lessons from '../../api/lesson-instances/index.js';
import reports from '../../api/session-reports/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents } from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

describe('a participant added by mistake', () => {
  let org;
  let teacher;
  let students;

  /** A lesson yesterday with one participant per status. */
  async function seedLesson(statuses) {
    const [lesson] = await insertRows('lesson_instances', [{
      org_id: org.orgId, instructor_employee_id: org.employeeId, service_id: org.serviceId,
      datetime_start: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), duration_minutes: 45, status: 'scheduled', created_source: 'one_time',
      metadata: { note: 'נשאר' },
    }]);
    const participants = await insertRows('lesson_participants', statuses.map((status, index) => ({
      org_id: org.orgId, lesson_instance_id: lesson.id, student_id: students[index].studentId,
      client_profile_id: students[index].clientProfileId, participant_status: status,
    })));
    return { lesson, participants };
  }
  const remove = ({ lesson }, participant, { as = org, ...body } = {}) => call(lessons, org, {
    method: 'PATCH', as, body: { action: 'remove-participant', instance_id: lesson.id, participant_id: participant.id, ...body },
  });
  const lessonRow = async (id) => (await admin.from('lesson_instances').select('*').eq('id', id).single()).data;

  before(async () => {
    org = await seedOrg('remove');
    teacher = await seedMember(org.orgId, 'rm-teacher', 'member');
    await admin.from('Employees').update({ user_id: teacher.userId }).eq('id', org.employeeId);
    await admin.from('organizations').update({ permissions: { session_reports_enabled: true } }).eq('id', org.orgId);
    students = await seedStudents(org, 3);
  });

  it('is taken out by the office only, over the version on screen, and the log says who', async () => {
    const seeded = await seedLesson(['scheduled', 'attended']);
    const [mistake, attended] = seeded.participants;
    assertStatus(await remove(seeded, mistake, { as: teacher }), 403);
    assertStatus(await remove(seeded, mistake, { expected_version: 99 }), 409);
    const removed = await remove(seeded, mistake, { expected_version: mistake.version });
    assertStatus(removed, 200);
    assert.deepEqual(removed.body.participants.map((row) => row.id), [attended.id]);
    const after = await lessonRow(seeded.lesson.id);
    assert.equal(after.status, 'completed', 'everyone who is left was marked');
    assert.equal(after.metadata.note, 'נשאר');
    assert.ok(after.version > seeded.lesson.version, 'an open window of this lesson is out of date');
    assertStatus(await remove(seeded, mistake), 404);
    const history = (await readRows('history_log', org.orgId)).filter((row) => row.entity_id === mistake.id && row.operation === 'delete');
    assert.deepEqual(history.map((row) => row.changed_by), [org.userId]);
    const audit = (await readRows('audit_log', org.orgId)).filter((row) => row.event_type === 'calendar.lesson_participant.removed');
    assert.deepEqual(audit.map((row) => row.resource_id), [mistake.id]);
  });

  it('stays when marked, when alone, and when a line was sent to a fund', async () => {
    const marked = await seedLesson(['no_show', 'scheduled']);
    assert.equal((await remove(marked, marked.participants[0])).body.message, 'participant_marked');

    const alone = await seedLesson(['scheduled']);
    assert.equal((await remove(alone, alone.participants[0])).body.message, 'last_participant');

    const sent = await seedLesson(['scheduled', 'scheduled']);
    const [provider] = await insertRows('hmo_providers', [{ org_id: org.orgId, name: `קופה ${crypto.randomUUID()}` }]);
    const [track] = await insertRows('hmo_provider_tracks', [{ org_id: org.orgId, provider_id: provider.id, name: 'מסלול' }]);
    const [authorization] = await insertRows('hmo_authorizations', [{
      org_id: org.orgId, student_id: students[0].studentId, service_id: org.serviceId, provider_id: provider.id, provider_track_id: track.id,
      authorized_lessons: 5, valid_from: '2026-01-01', status: 'active',
    }]);
    await insertRows('insurance_submissions', [{
      org_id: org.orgId, lesson_participant_id: sent.participants[0].id, hmo_authorization_id: authorization.id, voided_at: new Date().toISOString(),
    }]);
    assert.equal((await remove(sent, sent.participants[0])).body.message, 'participant_sent_to_fund');
    for (const { lesson, participants } of [marked, alone, sent]) {
      const rows = (await readRows('lesson_participants', org.orgId)).filter((row) => row.lesson_instance_id === lesson.id);
      assert.equal(rows.length, participants.length);
    }
  });

  it('two people removing the last two leave one of them', async () => {
    const seeded = await seedLesson(['scheduled', 'scheduled']);
    const results = await Promise.all(seeded.participants.map((participant) => remove(seeded, participant)));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.equal(results.find((result) => result.status === 409).body.message, 'last_participant');
  });

  it('with a report waits until it is voided, and the voided report stays in the student\'s file', async () => {
    const seeded = await seedLesson(['scheduled', 'scheduled']);
    const [form] = await insertRows('forms', [{ org_id: org.orgId, name: 'דיווח', form_usage: 'session_report', form_schema: { sections: [] }, version: 1, is_active: true }]);
    const [report] = await insertRows('form_submissions', [{
      org_id: org.orgId, form_id: form.id, source: 'internal', answers: { summary: 'טעות' }, otp_metadata: {}, submitted_at: new Date().toISOString(),
      lesson_participant_id: seeded.participants[0].id, student_id: students[0].studentId, client_profile_id: students[0].clientProfileId, service_id: org.serviceId,
    }]);
    assert.equal((await remove(seeded, seeded.participants[0])).body.message, 'participant_has_report');
    assertStatus(await call(reports, org, { method: 'PATCH', bindingData: { reportId: report.id }, body: { void: true, reason: 'נוסף בטעות' } }), 200);
    assertStatus(await remove(seeded, seeded.participants[0]), 200);

    const listed = await call(reports, org, { method: 'GET', query: { student_id: students[0].studentId } });
    assertStatus(listed, 200);
    assert.deepEqual(listed.body.reports.map((row) => [row.id, row.answers.summary, row.metadata.void_reason, row.metadata.removed_lesson.lesson_instance_id]),
      [[report.id, 'טעות', 'נוסף בטעות', seeded.lesson.id]]);
    const own = await call(reports, org, { method: 'GET', as: teacher, query: { student_id: students[0].studentId } });
    assert.ok(own.status === 403 || own.body.reports.length === 0, 'an instructor reads reports by the lesson only');
  });
});
