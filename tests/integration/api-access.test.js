/* eslint-env node */
/**
 * What an instructor, the office and an admin may read and change through the API, against a real
 * database (local Supabase stack): documents, the access of a disabled employee, files of an import
 * workspace, ids that come in a request body, and the endpoints that name clients.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import calendarConflicts from '../../api/calendar-conflicts/index.js';
import documents from '../../api/documents/index.js';
import documentsDownload from '../../api/documents-download/index.js';
import employeeActivity from '../../api/employee-activity/index.js';
import hmoAuthorizations from '../../api/hmo-authorizations/index.js';
import importWorkspaces from '../../api/import-workspaces/index.js';
import importDownloadUrl from '../../api/import-workspaces-download-url/index.js';
import instructorBreaks from '../../api/instructor-breaks/index.js';
import breakTemplates from '../../api/instructor-break-templates/index.js';
import instructors from '../../api/instructors/index.js';
import templateOverrides from '../../api/lesson-template-overrides/index.js';
import studentsCheckId from '../../api/students-check-id/index.js';
import complianceSummary from '../../api/students-compliance-summary/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { ensureMembership } from '../../api/_shared/org-bff.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { startLocalS3Server } from '../support/local-s3-server.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');
}

const RUN_ID = `api-access-${Date.now()}-${randomBytes(3).toString('hex')}`;
const PASSWORD = `Test-${randomUUID()}`;
const db = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const orgs = {};
const people = {};
const employees = {};
const students = {};
const services = {};
let template;
let storage;

after(async () => {
  await storage?.close();
  await cleanupTestOrgs({
    orgIds: Object.values(orgs).map((org) => org.id),
    userIds: Object.values(people).map((person) => person.id),
  });
});

async function insertRow(table, row) {
  const { data, error } = await db.from(table).insert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

async function createPerson(key) {
  const email = `${RUN_ID}-${key}@test.local`;
  const { data, error } = await db.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error) throw error;
  const browser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const signIn = await browser.auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) throw signIn.error;
  people[key] = { id: data.user.id, email, token: signIn.data.session.access_token };
}

async function call(handler, method, as, { body, query = {}, params = {}, headers = {} } = {}) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ...storage.env }, log, res: null, bindingData: params };
  await handler(context, {
    method,
    url: 'http://local/api',
    headers: { authorization: `Bearer ${people[as].token}`, 'x-org-id': orgs.own.id, ...headers },
    query: { org_id: orgs.own.id, ...query },
    params,
    body,
  });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' && payload ? JSON.parse(payload) : payload };
}

function uploadBody(entityType, entityId, content, fileName = 'file.pdf') {
  const boundary = 'test-boundary';
  const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Buffer.from(`${field('org_id', orgs.own.id)}${field('entity_type', entityType)}${field('entity_id', entityId)}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/pdf\r\n\r\n${content}\r\n--${boundary}--\r\n`),
  };
}

const addDocument = (entityType, entityId, change = {}) => insertRow('Documents', {
  org_id: orgs.own.id, entity_type: entityType, entity_id: entityId, name: 'מסמך', original_name: 'a.pdf',
  path: `managed/${orgs.own.id}/${randomUUID()}.pdf`, type: 'application/pdf', ...change,
});

async function createStudent(key, org, firstName) {
  const profile = await insertRow('client_profiles', {
    org_id: org.id, first_name: firstName, last_name: 'בדיקה', identity_number: `${String(Date.now()).slice(-7)}${Object.keys(students).length}0`,
  });
  students[key] = { ...await insertRow('students', { org_id: org.id, client_profile_id: profile.id }), profile };
}

before(async () => {
  storage = await startLocalS3Server();
  for (const key of ['owner', 'admin', 'office', 'instructor', 'colleague', 'managing']) await createPerson(key);
  for (const key of ['own', 'other']) {
    orgs[key] = await insertRow('organizations', {
      name: `${RUN_ID} ${key}`, slug: `${RUN_ID}-${key}`, created_by: people.owner.id,
      storage_profile: { mode: 'managed', managed: { namespace: 'test', active: true } },
    });
    services[key] = await insertRow('Services', { org_id: orgs[key].id, name: 'רכיבה' });
  }
  for (const [key, role] of [['owner', 'owner'], ['admin', 'admin'], ['office', 'office'], ['instructor', 'instructor'], ['colleague', 'instructor'], ['managing', 'admin']]) {
    await insertRow('org_memberships', { org_id: orgs.own.id, user_id: people[key].id, role });
  }
  for (const key of ['instructor', 'colleague', 'managing', 'owner']) {
    employees[key] = await insertRow('Employees', {
      org_id: orgs.own.id, user_id: people[key].id, first_name: key, employee_id: `${RUN_ID}-${key}`, is_active: true,
    });
  }
  employees.other = await insertRow('Employees', { org_id: orgs.other.id, first_name: 'other', employee_id: `${RUN_ID}-o`, is_active: true });
  await createStudent('mine', orgs.own, 'דנה');
  await createStudent('notMine', orgs.own, 'יואב');
  await createStudent('other', orgs.other, 'זר');
  template = await insertRow('lesson_templates', {
    org_id: orgs.own.id, student_id: students.mine.id, instructor_employee_id: employees.instructor.id, service_id: services.own.id,
    day_of_week: 'sunday', time_of_day: '10:00', duration_minutes: 30, valid_from: '2026-01-01',
  });
});

describe('documents', () => {
  const list = (as, entityType, entityId) => call(documents, 'GET', as, { query: { entity_type: entityType, entity_id: entityId } });

  it('an instructor reads the documents of their own students only', async () => {
    const own = await addDocument('student', students.mine.id, { url: 'https://files.example.com/a.pdf' });
    const foreign = await addDocument('student', students.notMine.id);
    const mine = await list('instructor', 'student', students.mine.id);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.documents.map((row) => row.id), [own.id]);
    assert.equal(mine.body.documents[0].url, undefined, 'the storage address stays on the server');
    assert.equal((await list('instructor', 'student', students.notMine.id)).status, 403);
    assert.equal((await list('office', 'student', students.notMine.id)).status, 200);

    const download = (as, id) => call(documentsDownload, 'GET', as, { query: { document_id: id, preview: 'true' } });
    assert.equal((await download('instructor', foreign.id)).status, 403);
    const opened = await download('instructor', own.id);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const address = new URL(opened.body.url);
    assert.ok(address.searchParams.get('X-Amz-Signature'));
    assert.ok(Number(address.searchParams.get('X-Amz-Expires')) <= 300);
  });

  it('a student of another org is not found, for an admin too', async () => {
    assert.equal((await list('admin', 'student', students.other.id)).status, 404);
    assert.equal((await call(documents, 'POST', 'admin', uploadBody('student', students.other.id, '%PDF-1.7'))).status, 404);
  });

  it('an instructor opens and uploads their own employee documents, not a colleague\'s', async () => {
    assert.equal((await list('instructor', 'instructor', employees.instructor.id)).status, 200);
    assert.equal((await list('instructor', 'instructor', employees.colleague.id)).status, 403);
    const uploaded = await call(documents, 'POST', 'instructor', uploadBody('instructor', employees.instructor.id, '%PDF-1.7 x', 'a.html'));
    assert.equal(uploaded.status, 207, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.files.length, 1, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.files[0].type, 'application/pdf');
    assert.match([...storage.files.keys()].find((key) => key.includes(uploaded.body.files[0].id)), /\.pdf$/);
  });

  it('a file whose content is not a document is refused', async () => {
    const { body } = await call(documents, 'POST', 'admin', uploadBody('student', students.mine.id, '<html></html>'));
    assert.equal(body.files.length, 0);
    assert.equal(body.errors[0].error, 'unsupported_file_type');
  });

  it('several files chosen for one required document all count for it, and a refused file says why', async () => {
    const boundary = 'several';
    const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const file = (name, content) => `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n${content}\r\n`;
    const definitionId = randomUUID();
    const answer = await call(documents, 'POST', 'office', {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: Buffer.from([
        field('org_id', orgs.own.id), field('entity_type', 'student'), field('entity_id', students.mine.id), field('definition_id', definitionId),
        ...['צד א.pdf', 'צד ב.pdf', 'שנה.pdf'].map((name, index) => `${file(name, `%PDF-1.7 ${name}`)}${field('expiration_date', ['', '2027-05-01', '0026-05-01'][index])}`),
        `--${boundary}--\r\n`,
      ].join('')),
    });
    assert.deepEqual(answer.body.files.map((row) => [row.original_name, row.definition_id, row.expiration_date || null]), [
      ['צד א.pdf', definitionId, null], ['צד ב.pdf', definitionId, '2027-05-01'],
    ]);
    assert.deepEqual(answer.body.errors, [{ fileName: 'שנה.pdf', error: 'invalid_document_date' }]);
  });

  it('a document keeps a name and real dates', async () => {
    const document = await addDocument('student', students.mine.id);
    const edit = (body) => call(documents, 'PUT', 'office', { params: { id: document.id }, body });
    for (const [body, code] of [[{ name: '  ' }, 'document_name_required'], [{ name: null }, 'document_name_required'], [{ expiration_date: '0026-05-01' }, 'invalid_document_date'], [{ relevant_date: '2026-02-31' }, 'invalid_document_date']]) {
      const answer = await edit(body);
      assert.deepEqual([answer.status, answer.body.error], [400, code], JSON.stringify(answer.body));
    }
    assert.equal((await edit({ name: 'אישור', relevant_date: '1998-01-01', expiration_date: '' })).status, 200);
  });

  it('the office and an admin delete a student document, an instructor does not', async () => {
    const remove = (as, id) => call(documents, 'DELETE', as, { params: { id } });
    const [first, second] = [await addDocument('student', students.mine.id), await addDocument('student', students.mine.id)];
    assert.equal((await remove('instructor', first.id)).status, 403);
    assert.equal((await remove('office', first.id)).status, 200);
    assert.equal((await remove('admin', second.id)).status, 200);
  });

  it('the office manages the documents of the farm; an instructor reads them only when they are open to them', async () => {
    const farm = orgs.own.id;
    const added = await call(documents, 'POST', 'office', uploadBody('organization', farm, '%PDF-1.7 fire'));
    assert.equal(added.status, 207, JSON.stringify(added.body));
    const id = (await list('office', 'organization', farm)).body.documents[0].id;
    const open = (as) => call(documentsDownload, 'GET', as, { query: { document_id: id, preview: 'true' } });
    assert.equal((await open('office')).status, 200);
    assert.equal((await call(documents, 'PUT', 'office', { params: { id }, body: { name: 'אחר' } })).status, 200);
    assert.equal((await call(documents, 'POST', 'office', uploadBody('organization', orgs.other.id, '%PDF-1.7'))).status, 404);

    assert.deepEqual([(await list('instructor', 'organization', farm)).status, (await open('instructor')).status], [403, 403]);
    await insertRow('Settings', { org_id: farm, key: 'org_documents_member_visibility', settings_value: true });
    assert.deepEqual([(await list('instructor', 'organization', farm)).status, (await open('instructor')).status], [200, 200]);
    assert.equal((await call(documents, 'POST', 'instructor', uploadBody('organization', farm, '%PDF-1.7'))).status, 403);
    assert.equal((await call(documents, 'PUT', 'instructor', { params: { id }, body: { name: 'x' } })).status, 403);
    assert.equal((await call(documents, 'DELETE', 'instructor', { params: { id } })).status, 403);
    assert.equal((await call(documents, 'DELETE', 'office', { params: { id } })).status, 200);
  });
});

describe('disabling an employee', () => {
  const roleOf = (key) => ensureMembership(db, orgs.own.id, people[key].id);
  const setActive = (id, isActive) => call(instructors, 'PUT', 'admin', { body: { id, is_active: isActive } });

  it('closes the access of the linked account, and enabling opens it', async () => {
    const closed = await call(instructors, 'DELETE', 'admin', { body: { id: employees.colleague.id } });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal(closed.body.account_access, 'closed');
    assert.equal(closed.body.is_active, false);
    assert.equal(await roleOf('colleague'), null);
    const opened = await setActive(employees.colleague.id, true);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.account_access, 'opened');
    assert.equal(opened.body.is_active, true);
    assert.equal(await roleOf('colleague'), 'instructor');
  });

  it('closes and opens the access of an admin only for an owner, and never closes an owner', async () => {
    const asOwner = (id, isActive) => call(instructors, 'PUT', 'owner', { body: { id, is_active: isActive } });
    for (const answer of [await setActive(employees.managing.id, false), await call(instructors, 'DELETE', 'admin', { body: { id: employees.managing.id } })]) {
      assert.deepEqual([answer.status, answer.body.message], [403, 'admin_access_requires_owner']);
    }
    assert.equal(await roleOf('managing'), 'admin');
    assert.equal((await asOwner(employees.managing.id, false)).body.account_access, 'closed');
    assert.equal(await roleOf('managing'), null);
    assert.equal((await asOwner(employees.managing.id, true)).body.account_access, 'opened');
    assert.equal(await roleOf('managing'), 'admin');
    const kept = await asOwner(employees.owner.id, false);
    assert.deepEqual([kept.body.account_access, kept.body.is_active], ['owner_kept', false]);
    assert.equal(await roleOf('owner'), 'owner');
    assert.equal((await setActive(employees.other.id, false)).status, 404);
  });

  it('is in the activity of the employee, without the internal details of the audit log', async () => {
    const { status, body } = await call(employeeActivity, 'GET', 'admin', { query: { employee_id: employees.colleague.id } });
    assert.equal(status, 200);
    assert.ok(body.items.length >= 2, JSON.stringify(body));
    for (const item of body.items) assert.deepEqual(Object.keys(item.metadata.details), ['updated_fields']);
  });
});

describe('files of an import workspace', () => {
  it('are only those in the workspace\'s own folder', async () => {
    const foreignKey = `managed/${orgs.other.id}/students/a.pdf`;
    const workspace = await insertRow('import_workspaces', { org_id: orgs.own.id, name: 'ייבוא' });
    const params = { workspaceId: workspace.id };
    const refused = await call(importWorkspaces, 'PATCH', 'admin', { params, body: { config: { objectKey: foreignKey } } });
    assert.deepEqual([refused.status, refused.body.message], [400, 'object_not_in_workspace']);

    // A config saved before the rule: the key is not opened, and deleting the workspace leaves the file.
    const ownKey = `imports/${orgs.own.id}/${workspace.id}/a.xlsx`;
    const { error } = await db.from('import_workspaces')
      .update({ config: { objectKey: ownKey, files: [{ objectKey: foreignKey }] } }).eq('id', workspace.id);
    assert.equal(error, null);
    storage.files.set(ownKey, Buffer.from('x')).set(foreignKey, Buffer.from('x'));
    const open = (objectKey) => call(importDownloadUrl, 'POST', 'admin', { params, body: { objectKey, object_key: objectKey }, query: { objectKey } });
    assert.ok((await open(foreignKey)).status >= 400);
    const own = await open(ownKey);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.ok(new URL(own.body.downloadUrl).searchParams.get('X-Amz-Signature'));
    const removed = await call(importWorkspaces, 'DELETE', 'admin', { params });
    assert.ok(removed.status < 300, JSON.stringify(removed.body));
    assert.equal(storage.files.has(ownKey), false);
    assert.equal(storage.files.has(foreignKey), true);
  });
});

describe('ids in a request body', () => {
  it('must be of a row in the same org', async () => {
    const override = { template_id: template.id, target_date: '2026-02-01', override_type: 'modify' };
    const results = [
      await call(instructorBreaks, 'POST', 'admin', { body: { instructor_employee_id: employees.other.id, datetime_start: '2026-02-01T08:00:00Z', duration_minutes: 10 } }),
      await call(breakTemplates, 'POST', 'admin', { body: { instructor_employee_id: employees.other.id, day_of_week: 'sunday', time_of_day: '08:00', duration_minutes: 10 } }),
      await call(templateOverrides, 'POST', 'admin', { body: { ...override, new_instructor_employee_id: employees.other.id } }),
      await call(templateOverrides, 'POST', 'admin', { body: { ...override, new_service_id: services.other.id } }),
      await call(hmoAuthorizations, 'POST', 'admin', { body: { student_id: students.other.id, provider_id: randomUUID(), provider_track_id: randomUUID(), authorized_lessons: 5 } }),
    ];
    assert.deepEqual(results.map((result) => [result.status, result.body.message]), [
      [404, 'instructor_not_found'], [404, 'instructor_not_found'], [404, 'instructor_not_found'], [404, 'service_not_found'], [404, 'student_not_found'],
    ]);
  });
});

describe('an instructor\'s own scope', () => {
  it('breaks: only their own, whatever was asked for', async () => {
    for (const key of ['instructor', 'colleague']) {
      const row = { org_id: orgs.own.id, instructor_employee_id: employees[key].id, duration_minutes: 10 };
      await insertRow('instructor_breaks', { ...row, datetime_start: '2026-02-01T08:00:00Z' });
      await insertRow('instructor_break_templates', { ...row, day_of_week: 'sunday', time_of_day: '08:00' });
    }
    const query = { start_date: '2026-02-01', end_date: '2026-02-01', instructor_employee_id: employees.colleague.id };
    for (const handler of [instructorBreaks, breakTemplates]) {
      const mine = await call(handler, 'GET', 'instructor', { query });
      assert.deepEqual(mine.body.map((row) => row.instructor_employee_id), [employees.instructor.id]);
      const all = await call(handler, 'GET', 'office', { query: { ...query, instructor_employee_id: '' } });
      assert.equal(all.body.length, 2);
    }
  });

  it('conflicts are checked by whoever schedules: the office, not an instructor', async () => {
    const lesson = await insertRow('lesson_instances', {
      org_id: orgs.own.id, instructor_employee_id: employees.colleague.id, service_id: services.own.id,
      datetime_start: '2026-02-03T08:00:00Z', duration_minutes: 30, status: 'scheduled', created_source: 'one_time',
    });
    await insertRow('lesson_participants', { org_id: orgs.own.id, lesson_instance_id: lesson.id, student_id: students.notMine.id, client_profile_id: students.notMine.profile.id, participant_status: 'scheduled' });
    const body = { datetime_start: '2026-02-03T08:00:00Z', duration_minutes: 30, student_ids: [students.notMine.id] };
    assert.equal((await call(calendarConflicts, 'POST', 'instructor', { body: { ...body, instructor_employee_id: employees.instructor.id } })).status, 403);
    const office = await call(calendarConflicts, 'POST', 'office', { body: { ...body, instructor_employee_id: employees.instructor.id } });
    assert.match(office.body.conflicts[0].message, /יואב/);
  });

  it('the identity number check and the documents summary are for the office', async () => {
    const query = { identity_number: students.notMine.profile.identity_number };
    assert.equal((await call(studentsCheckId, 'GET', 'instructor', { query })).status, 403);
    assert.equal((await call(studentsCheckId, 'GET', 'office', { query })).body.exists, true);
    await addDocument('student', students.notMine.id, { expiration_date: '2026-01-01' });
    assert.equal((await call(complianceSummary, 'GET', 'instructor')).status, 403);
    for (const filter of [{}, { student_ids: students.notMine.id }]) {
      assert.deepEqual((await call(complianceSummary, 'GET', 'admin', { query: filter })).body, { [students.notMine.id]: { expiredDocuments: 1 } });
    }
  });
});
