/**
 * Correcting and voiding a saved session report (api/session-reports), against a local Supabase stack:
 * who may, what happens when two people save together, and what a voided report no longer blocks.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import attendance from '../../api/calendar-attendance/index.js';
import reports from '../../api/session-reports/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents } from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

const SCHEMA = { sections: [{ id: 's', title: 'מהלך', questions: [{ id: 'summary', type: 'long_text', label: 'סיכום' }] }] };

describe('a saved session report', () => {
  let org;
  let author;
  let colleague;
  let office;
  let lesson;
  let participant;
  let report;

  const patch = (as, body) => call(reports, org, { method: 'PATCH', as, bindingData: { reportId: report.id }, body });
  const mark = (status) => call(attendance, org, { method: 'POST', as: office, body: { instance_id: lesson.id, participant_id: participant.id, participant_status: status } });
  const pending = async () => (await call(reports, org, { method: 'GET', as: office, query: { mode: 'pending', scope: 'all' } })).body;

  before(async () => {
    org = await seedOrg('reports', { instructors: 2 });
    [author, colleague, office] = [
      await seedMember(org.orgId, 'rep-author', 'member'),
      await seedMember(org.orgId, 'rep-colleague', 'member'),
      await seedMember(org.orgId, 'rep-office', 'office'),
    ];
    await admin.from('Employees').update({ user_id: author.userId }).eq('id', org.employeeIds[0]);
    await admin.from('Employees').update({ user_id: colleague.userId }).eq('id', org.employeeIds[1]);
    await admin.from('organizations').update({ permissions: { session_reports_enabled: true } }).eq('id', org.orgId);
    const [form] = await insertRows('forms', [{
      org_id: org.orgId, name: 'דיווח', form_usage: 'session_report', form_schema: SCHEMA, version: 1,
      published_at: new Date().toISOString(), is_active: true,
      metadata: { published_version: 1, published_form_schema: SCHEMA },
    }]);
    await admin.from('Services').update({ report_form_id: form.id }).eq('id', org.serviceId);
    const [student] = await seedStudents(org, 1);
    [lesson] = await insertRows('lesson_instances', [{
      org_id: org.orgId, instructor_employee_id: org.employeeIds[0], service_id: org.serviceId,
      datetime_start: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), duration_minutes: 45, status: 'scheduled', created_source: 'one_time',
    }]);
    [participant] = await insertRows('lesson_participants', [{
      org_id: org.orgId, lesson_instance_id: lesson.id, student_id: student.studentId, client_profile_id: student.clientProfileId, participant_status: 'scheduled',
    }]);
    const created = await call(reports, org, { method: 'POST', as: author, body: { lesson_participant_id: participant.id, answers: { summary: 'רכיבה' } } });
    assertStatus(created, 201);
    report = created.body;
  });

  it('is corrected by who wrote it and by the office, never by another instructor', async () => {
    assertStatus(await patch(colleague, { answers: { summary: 'לא שלי' } }), 403);
    const corrected = await patch(author, { answers: { summary: 'רכיבה טובה' }, expected_last_edited_at: null });
    assertStatus(corrected, 200);
    assert.equal(corrected.body.answers.summary, 'רכיבה טובה');
    const stale = await patch(office, { answers: { summary: 'נוסח ישן' }, expected_last_edited_at: null });
    assertStatus(stale, 409);
    assert.equal(stale.body.message, 'report_changed');
    const version = corrected.body.metadata.last_edited_at;
    const together = await Promise.all(['א', 'ב', 'ג'].map((summary) => patch(office, { answers: { summary }, expected_last_edited_at: version })));
    assert.deepEqual(together.map((result) => result.status).sort(), [200, 409, 409]);
  });

  it('blocks an absence until the office voids it, and stays with its reason and answers', async () => {
    assertStatus(await mark('no_show'), 409);
    assertStatus(await patch(author, { void: true, reason: 'טעות' }), 403);
    assertStatus(await patch(office, { void: true, reason: '  ' }), 400);
    const voided = await patch(office, { void: true, reason: 'נשמר לתלמיד הלא נכון', answers: { summary: 'לא נשמר' } });
    assertStatus(voided, 200);
    assert.ok(voided.body.voided_at);
    assert.notEqual(voided.body.answers.summary, 'לא נשמר', 'voiding does not change the answers');
    assert.equal(voided.body.metadata.void_reason, 'נשמר לתלמיד הלא נכון');
    assert.equal((await patch(office, { answers: { summary: 'אחרי' } })).body.message, 'report_voided');

    const list = await call(reports, org, { method: 'GET', as: office, query: { lesson_instance_id: lesson.id } });
    assert.deepEqual(list.body.reports.map((row) => Boolean(row.voided_at)), [true]);
    assert.deepEqual((await pending()).items.map((row) => row.lesson_participant_id), [participant.id], 'the lesson waits for a report again');
    assert.equal((await pending()).documented_unconfirmed_total, 0);
    const events = await readRows('audit_log', org.orgId, 'id, event_type, details');
    assert.equal(events.filter((row) => row.event_type === 'session_report.voided').length, 1);
    assert.ok(!JSON.stringify(events).includes('הלא נכון'), 'the reason stays out of the log');
  });

  it('is replaced by a new report, and once that one is voided the absence can be marked', async () => {
    const again = await call(reports, org, { method: 'POST', as: author, body: { lesson_participant_id: participant.id, answers: { summary: 'חדש' } } });
    assertStatus(again, 201);
    assertStatus(await call(reports, org, { method: 'POST', as: author, body: { lesson_participant_id: participant.id, answers: {} } }), 409);
    report = again.body;
    assertStatus(await patch(office, { void: true, reason: 'לא היה שיעור' }), 200);
    assertStatus(await mark('no_show'), 200);
  });
});
