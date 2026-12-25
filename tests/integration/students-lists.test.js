/**
 * The client lists with a farm-sized organisation, against a local Supabase stack: the client
 * profiles, the students roster, the reports documented but not confirmed, and the missing required
 * forms. A list is correct at 500 clients, takes a number of requests that does not grow with its
 * rows, and answers 500 when one of its reads fails instead of showing part of the data.
 * Also: what the audit log keeps of a client and of a report (names of fields, no values), and the
 * import commit that cannot save a status.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/students-lists.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import clientProfilesHandler from '../../api/client-profiles/index.js';
import importCommitHandler from '../../api/import-commit-chunk/index.js';
import requiredFormsHandler from '../../api/student-required-forms/index.js';
import sessionReportsHandler from '../../api/session-reports/index.js';
import studentsListHandler from '../../api/students-list/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, seedOrg, startProxy } from './students-fixture.js';

const STUDENTS = 500;
const GUARDIANS = 450;
const CLIENTS_ONLY = 40;
const REPORTS = 230;

let org;
let service;
let form;
let template;
let students;
let clientsOnly;
const proxies = [];
const proxy = async (shouldFail) => {
  const started = await startProxy(shouldFail);
  proxies.push(started);
  return started;
};

after(async () => {
  await Promise.all(proxies.map((started) => started.close()));
  await cleanupTestOrgs(cleanup);
});

const number = (index) => String(index).padStart(4, '0');

before(async () => {
  org = await seedOrg('students-lists');
  const { error: permissionError } = await admin.from('organizations').update({ permissions: { session_reports_enabled: true } }).eq('id', org.orgId);
  if (permissionError) throw permissionError;

  const profiles = await insertRows('client_profiles', Array.from({ length: STUDENTS }, (_, index) => ({
    org_id: org.orgId, first_name: 'תלמיד', last_name: number(index), identity_number: `9000${number(index)}`,
  })));
  const studentRows = await insertRows('students', profiles.map((profile) => ({ org_id: org.orgId, client_profile_id: profile.id })));
  students = studentRows.map((row) => ({ studentId: row.id, profileId: row.client_profile_id }));
  const guardians = await insertRows('guardians', Array.from({ length: GUARDIANS }, (_, index) => ({
    org_id: org.orgId, first_name: 'הורה', last_name: number(index),
  })));
  await insertRows('client_guardians', guardians.map((guardian, index) => ({
    org_id: org.orgId, client_profile_id: profiles[index].id, guardian_id: guardian.id, relationship: 'mother', is_primary: true,
  })));
  clientsOnly = await insertRows('client_profiles', Array.from({ length: CLIENTS_ONLY }, (_, index) => ({
    org_id: org.orgId, first_name: 'לקוח', last_name: number(index), email: `client${index}@test.local`,
  })));

  [form] = await insertRows('forms', [{ org_id: org.orgId, name: 'הצהרת בריאות', form_schema: { fields: [] }, form_usage: 'required_form' }]);
  const [reportForm] = await insertRows('forms', [{ org_id: org.orgId, name: 'סיכום', form_schema: { fields: [] }, form_usage: 'session_report' }]);
  [service] = await insertRows('Services', [{
    org_id: org.orgId, name: 'רכיבה', duration_minutes: 45, report_form_id: reportForm.id,
    required_forms: [{ form_id: form.id, label: 'בריאות', enforcement: 'block' }],
  }]);
  const [instructor] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'רון', last_name: 'מדריך', employee_id: crypto.randomUUID() }]);
  [template] = await insertRows('lesson_templates', [{
    org_id: org.orgId, instructor_employee_id: instructor.id, service_id: service.id, day_of_week: 'monday',
    time_of_day: '09:00', duration_minutes: 45, valid_from: '2025-01-01', is_active: true,
  }]);
  await insertRows('lesson_template_participants', students.map((student) => ({
    org_id: org.orgId, template_id: template.id, student_id: student.studentId,
  })));
  // The first two students were sent the form; the second one submitted it.
  await insertRows('form_submissions', ['sent', 'submitted'].map((status, index) => ({
    org_id: org.orgId, form_id: form.id, service_id: service.id, client_profile_id: students[index].profileId,
    student_id: students[index].studentId, answers: {}, otp_metadata: {},
    metadata: { workflow_kind: 'required_form', workflow_status: status },
  })));

  // Past lessons with a report, whose attendance nobody marked.
  const lessons = await insertRows('lesson_instances', Array.from({ length: REPORTS }, (_, index) => ({
    org_id: org.orgId, datetime_start: new Date(Date.UTC(2025, 0, 1, 8) + index * 86400000).toISOString(),
    duration_minutes: 45, status: 'scheduled', instructor_employee_id: instructor.id, service_id: service.id, created_source: 'one_time',
  })));
  const participants = await insertRows('lesson_participants', lessons.map((lesson, index) => ({
    org_id: org.orgId, lesson_instance_id: lesson.id, client_profile_id: students[index].profileId,
    student_id: students[index].studentId, participant_status: 'scheduled',
  })));
  await insertRows('form_submissions', participants.map((participant) => ({
    org_id: org.orgId, form_id: reportForm.id, client_profile_id: participant.client_profile_id, student_id: participant.student_id,
    service_id: service.id, lesson_participant_id: participant.id, answers: { mood: 'סוד קליני' }, otp_metadata: {},
    source: 'internal', is_legacy: false, metadata: { authored_by: org.userId },
  })));
  // One client who is not a student had a lesson; another had one and waits for a regular place.
  await insertRows('lesson_participants', [clientsOnly[0], clientsOnly[1]].map((profile) => ({
    org_id: org.orgId, lesson_instance_id: lessons[0].id, client_profile_id: profile.id, participant_status: 'attended',
  })));
  await insertRows('waiting_list_entries', [{ org_id: org.orgId, client_profile_id: clientsOnly[1].id, desired_service_id: service.id }]);
});

describe('the client profiles list', () => {
  const list = (query, options = {}) => call(clientProfilesHandler, org, 'GET', { query, ...options });

  it('returns every client with their guardian, in a bounded number of requests', async () => {
    const counting = await proxy();
    const result = await list({ status: 'all' }, { supabaseUrl: counting.url });
    assert.equal(result.status, 200, explain({ ...result, body: null }));
    assert.equal(result.body.length, STUDENTS + CLIENTS_ONLY);
    assert.equal(result.body.filter((row) => row.guardian).length, GUARDIANS);
    assert.equal(result.body.filter((row) => row.is_student).length, STUDENTS);
    assert.ok(counting.requests.length < 40, `${counting.requests.length} requests`);
  });

  it('filters by kind and by one-time customers', async () => {
    assert.equal((await list({})).body.length, CLIENTS_ONLY);
    assert.equal((await list({ status: 'student' })).body.length, STUDENTS);
    assert.deepEqual((await list({ segment: 'one_time_customers' })).body.map((row) => row.id), [clientsOnly[0].id]);
    assert.equal((await list({ status: 'other' })).status, 400);
  });

  it('a one-time customer who was just added is in their list before any lesson or form', async () => {
    const created = await call(clientProfilesHandler, org, 'POST', {
      body: { first_name: 'חד', last_name: 'פעמי', phone: '0500000077' },
    });
    assert.equal(created.status, 201, explain(created));
    const ids = (await list({ segment: 'one_time_customers' })).body.map((row) => row.id);
    assert.ok(ids.includes(created.body.id));
    const { error } = await admin.from('client_profiles').delete().eq('id', created.body.id);
    assert.equal(error, null);
  });

  it('pages with the exact total', async () => {
    const result = await list({ status: 'student', pagination: 'true', limit: '100', offset: '450' });
    assert.equal(result.body.total, STUDENTS);
    assert.equal(result.body.data.length, 50);
    assert.equal(result.body.has_more, false);
    assert.equal(result.body.data[0].last_name, number(450));
  });

  it('searches the text as it is: a full name matches, filter syntax is only text', async () => {
    assert.deepEqual((await list({ status: 'all', search: 'תלמיד 0123' })).body.map((row) => row.last_name), ['0123']);
    for (const search of ['%', 'x,first_name.ilike.*', 'a),or(id.not.is.null', '"']) {
      const result = await list({ status: 'all', search });
      assert.equal(result.status, 200, explain(result));
      assert.deepEqual(result.body, [], search);
    }
  });

  it('fails when the guardians cannot be read', async () => {
    const failing = await proxy((method, path) => path.startsWith('/rest/v1/client_guardians'));
    assert.equal((await list({ status: 'all' }, { supabaseUrl: failing.url })).status, 500);
  });

  it('the students roster returns all 500 with their guardians', async () => {
    const result = await call(studentsListHandler, org, 'GET', { query: { status: 'active' } });
    assert.equal(result.status, 200, explain({ ...result, body: null }));
    assert.equal(result.body.length, STUDENTS);
    assert.equal(result.body.filter((row) => row.guardian).length, GUARDIANS);
  });
});

describe('reports documented but not confirmed', () => {
  const pending = (options = {}) => call(sessionReportsHandler, org, 'GET', { query: { mode: 'pending', scope: 'all' }, ...options });

  it('lists the latest 200 and the full count', async () => {
    const result = await pending();
    assert.equal(result.status, 200, explain(result));
    assert.equal(result.body.documented_unconfirmed_total, REPORTS);
    assert.equal(result.body.documented_unconfirmed.length, 200);
    const [latest] = result.body.documented_unconfirmed;
    assert.equal(latest.student_id, students[REPORTS - 1].studentId);
    assert.equal(latest.student_name, `תלמיד ${number(REPORTS - 1)}`);
    assert.equal(latest.instructor_name, 'רון מדריך');
    assert.equal(latest.service_name, 'רכיבה');
    assert.ok(latest.report_id && latest.report_submitted_at && latest.lesson_participant_id && latest.lesson_datetime_start);
  });

  it('fails when the list cannot be read', async () => {
    const failing = await proxy((method, path) => path.includes('list_documented_unconfirmed_reports'));
    assert.equal((await pending({ supabaseUrl: failing.url })).status, 500);
  });
});

describe('required forms', () => {
  const compliance = (action, query = {}, options = {}) => call(requiredFormsHandler, org, 'GET', { query, params: { action }, ...options });

  it('shows one client\'s forms, by student and by client', async () => {
    for (const [index, status] of ['pending', 'submitted', 'missing'].entries()) {
      const byStudent = await compliance('compliance', { student_id: students[index].studentId });
      assert.equal(byStudent.status, 200, explain(byStudent));
      assert.deepEqual(byStudent.body.map((row) => [row.form_name, row.status]), [['הצהרת בריאות', status]]);
      assert.deepEqual((await compliance('compliance', { client_profile_id: students[index].profileId })).body, byStudent.body);
    }
    assert.deepEqual((await compliance('compliance', { client_profile_id: clientsOnly[0].id })).body, []);
    assert.equal((await compliance('compliance', { student_id: crypto.randomUUID() })).status, 404);
  });

  it('shows what is missing for 500 students', async () => {
    const result = await compliance('compliance-bulk');
    assert.equal(result.status, 200, explain({ ...result, body: null }));
    const rows = result.body[template.id];
    assert.equal(rows.length, STUDENTS - 1);
    assert.deepEqual(rows.filter((row) => row.status === 'pending').map((row) => row.student_id), [students[0].studentId]);
  });

  it('fails when a read fails, for one client and for all', async () => {
    for (const table of ['form_submissions', 'lesson_template_participants', 'forms']) {
      const failing = await proxy((method, path) => path.startsWith(`/rest/v1/${table}?`));
      assert.equal((await compliance('compliance', { student_id: students[0].studentId }, { supabaseUrl: failing.url })).status, 500, table);
      assert.equal((await compliance('compliance-bulk', {}, { supabaseUrl: failing.url })).status, 500, table);
    }
  });
});

describe('the audit log keeps no personal values and no clinical answers', () => {
  it('of a client created and edited', async () => {
    const created = await call(clientProfilesHandler, org, 'POST', { body: { first_name: 'סודית', last_name: 'מאוד', phone: '0509998877' } });
    assert.equal(created.status, 201, explain(created));
    const edited = await call(clientProfilesHandler, org, 'PATCH', { body: { phone: '0509998866' }, params: { clientProfileId: created.body.id } });
    assert.equal(edited.status, 200, explain(edited));
    const rows = await rowsOf('audit_log', org.orgId, { resource_id: created.body.id });
    assert.deepEqual(rows.map((row) => row.event_type).sort(), ['client_profile.created', 'client_profile.updated']);
    assert.doesNotMatch(JSON.stringify(rows), /0509998|סודית|מאוד/);
    assert.deepEqual(rows.find((row) => row.event_type === 'client_profile.updated').details.updated_fields, ['phone']);
  });

  it('of a report edited', async () => {
    const [report] = await rowsOf('form_submissions', org.orgId, { client_profile_id: students[5].profileId });
    const edited = await call(sessionReportsHandler, org, 'PATCH', { body: { answers: { mood: 'סוד חדש' } }, params: { reportId: report.id } });
    assert.equal(edited.status, 200, explain(edited));
    const rows = await rowsOf('audit_log', org.orgId, { resource_id: report.id });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.answers_changed, true);
    assert.doesNotMatch(JSON.stringify(rows), /סוד/);
  });
});

describe('the import commit', () => {
  it('fails when the status of a candidate cannot be saved', async () => {
    const [workspace] = await insertRows('import_workspaces', [{ org_id: org.orgId, name: 'ייבוא', status: 'needs_review' }]);
    const [candidate] = await insertRows('import_candidates', [{
      org_id: org.orgId, workspace_id: workspace.id, import_key: 'row-1', entity_type: 'customer', status: 'skipped',
    }]);
    const commit = (supabaseUrl) => call(importCommitHandler, org, 'POST', {
      body: { candidate_ids: [candidate.id] }, params: { workspaceId: workspace.id }, supabaseUrl,
    });
    const noCandidateWrite = await proxy((method, path) => method === 'PATCH' && path.startsWith('/rest/v1/import_candidates'));
    const first = await commit(noCandidateWrite.url);
    assert.equal(first.status, 500, explain(first));
    const second = await commit(undefined);
    assert.equal(second.status, 200, explain(second));
  });

  it('the status of the workspace follows its rows once one of them is imported', async () => {
    const [workspace] = await insertRows('import_workspaces', [{ org_id: org.orgId, name: 'ייבוא', status: 'needs_review' }]);
    const add = (key, status) => insertRows('import_candidates', [{
      org_id: org.orgId, workspace_id: workspace.id, import_key: key, entity_type: 'customer', status,
    }]);
    const status = async () => (await rowsOf('import_workspaces', org.orgId, { id: workspace.id }))[0].status;
    const set = async (row, next) => {
      const { error } = await admin.from('import_candidates').update({ status: next }).eq('id', row.id);
      assert.equal(error, null);
    };
    const [one] = await add('row-1', 'ready');
    const [two] = await add('row-2', 'needs_review');
    await set(two, 'skipped');
    assert.equal(await status(), 'needs_review');
    await set(two, 'needs_review');
    await set(one, 'committed');
    assert.equal(await status(), 'partially_committed');
    await set(two, 'skipped');
    assert.equal(await status(), 'committed');
    const [three] = await add('row-3', 'needs_review');
    assert.equal(await status(), 'partially_committed');
    const { error } = await admin.from('import_candidates').delete().eq('id', three.id);
    assert.equal(error, null);
    assert.equal(await status(), 'committed');
  });
});
