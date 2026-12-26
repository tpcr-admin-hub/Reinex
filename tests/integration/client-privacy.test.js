/* eslint-env node */
/**
 * Sealing a client's details, reading them back for a legal demand, and the legal hold, through the
 * endpoints and against a real database. Each run uses keys of its own.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { after, before, it } from 'node:test';

import clientPrivacy from '../../api/system-admin-client-privacy/index.js';
import executePurge from '../../api/org-purge/execute/index.js';
import preparePurge from '../../api/org-purge/prepare/index.js';
import { checkDocumentAccess } from '../../api/_shared/document-access.js';
import sealClient from '../../api/system-admin-pseudonymize/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { RUN_ID, admin, cleanup, insertRows, rowsOf, seedOrg, seedUser } from './students-fixture.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
const KEY = crypto.randomBytes(32).toString('hex');
const NEW_KEY = crypto.randomBytes(32).toString('hex');

const IDENTITY = '000000018';
const PHONE = '+972500000011';
const EMAIL = 'client@example.test';
const GUARDIAN_PHONE = '+972500000022';
const NOTE = 'הערה פנימית רגישה';
const PERSONAL = [IDENTITY, PHONE, EMAIL, GUARDIAN_PHONE, NOTE];

let org;
let systemAdmin;

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('client-privacy');
  systemAdmin = await seedUser('privacy-admin');
  const { error } = await admin.from('profiles')
    .upsert({ id: systemAdmin.userId, first_name: 'admin', is_system_admin: true }, { onConflict: 'id' });
  if (error) throw error;
});

async function call(handler, body, { as = systemAdmin, env = {} } = {}) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  // The local-only setting stands in for the authenticator app of the admin.
  const context = {
    env: {
      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SYSTEM_ADMIN_ALLOW_WITHOUT_MFA: 'true',
      ORG_PURGE_CHALLENGE_SECRET: 'x'.repeat(32), STUDENT_PII_ENCRYPTION_KEY: KEY, ...env,
    },
    log, res: null, bindingData: {}, invocationId: RUN_ID,
  };
  await handler(context, {
    method: 'POST', headers: { authorization: `Bearer ${as.token}` }, query: {}, params: {}, body: { org_id: org.orgId, ...body },
  });
  const payload = context.res.body;
  return { status: context.res.status, headers: context.res.headers, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}

const seal = (client, options) => call(sealClient, {
  student_id: client.studentId, reason: 'family request, case 12', actor_confirmation: 'I confirm sealing this client',
}, options);
const recover = (client, options, legalBasis = 'Court order 12345-06-26') => call(clientPrivacy, {
  action: 'recover', student_id: client.studentId, legal_basis: legalBasis, requested_by: 'legal_demand',
}, options);
const hold = (client, action) => call(clientPrivacy, { action, client_profile_id: client.profileId, reason: 'claim 7' });

/** An inactive client with a guardian, every sealed column filled. */
async function seedClient(firstName, { active = false } = {}) {
  const [profile] = await insertRows('client_profiles', [{
    org_id: org.orgId, first_name: firstName, last_name: 'בדיקה', identity_number: `${IDENTITY}`.replace(/.$/, String(seedClient.count % 10)),
    phone: PHONE, email: EMAIL, date_of_birth: '2015-03-04', safety_note: NOTE, metadata: { origin: NOTE },
  }]);
  seedClient.count += 1;
  const [student] = await insertRows('students', [{
    org_id: org.orgId, client_profile_id: profile.id, notes_internal: NOTE, medical_provider: 'קופה', medical_flags: ['אלרגיה'], metadata: { level: 3 },
  }]);
  const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'הורה', last_name: firstName, phone: GUARDIAN_PHONE, email: EMAIL }]);
  await insertRows('client_guardians', [{ org_id: org.orgId, client_profile_id: profile.id, guardian_id: guardian.id, relationship: 'mother' }]);
  if (!active) {
    await insertRows('client_settings_history', [{
      org_id: org.orgId, client_profile_id: profile.id, setting_key: 'status', settings_value: 'inactive', effective_date: '2020-01-01',
    }]);
  }
  return { profileId: profile.id, studentId: student.id, guardianId: guardian.id, original: { profile, student, guardian } };
}
seedClient.count = 0;

const stored = async (client) => {
  const [[profile], [student], [guardian]] = await Promise.all([
    rowsOf('client_profiles', org.orgId, { id: client.profileId }),
    rowsOf('students', org.orgId, { id: client.studentId }),
    rowsOf('guardians', org.orgId, { id: client.guardianId }),
  ]);
  return { profile, student, guardian };
};
const auditRows = (resourceId) => rowsOf('audit_log', org.orgId, { resource_id: resourceId });
const expectAnswer = (answer, status, message) => assert.deepEqual([answer.status, answer.body?.message], [status, message], JSON.stringify(answer.body));

function assertOriginal({ details }, { profile, student, guardian }) {
  assert.equal(details.client.first_name, profile.first_name);
  for (const field of ['identity_number', 'phone', 'email', 'date_of_birth', 'safety_note', 'metadata']) {
    assert.deepEqual(details.client.values[field], profile[field], field);
  }
  for (const field of ['notes_internal', 'medical_provider', 'medical_flags', 'metadata']) assert.deepEqual(details.student.values[field], student[field], field);
  assert.equal(details.guardians[0].relationship, 'mother');
  for (const field of ['phone', 'email']) assert.equal(details.guardians[0].values[field], guardian[field], field);
}

it('a sealed client looks erased, and a system admin gets every original value back', async () => {
  const client = await seedClient('אטום');
  const sealed = await seal(client);
  assert.equal(sealed.status, 200, JSON.stringify(sealed.body));
  assert.deepEqual(sealed.body.guardians_anonymized, [client.guardianId]);

  const rows = await stored(client);
  const text = JSON.stringify(rows);
  for (const value of [client.original.profile.identity_number, PHONE, EMAIL, GUARDIAN_PHONE, NOTE]) assert.ok(!text.includes(value), `${value} is still readable`);
  assert.equal(rows.profile.first_name, 'אטום');
  assert.equal(rows.profile.privacy_status, 'anonymized');

  // The state weeks later: another key is in force, and the client is found by name.
  const later = { env: { STUDENT_PII_ENCRYPTION_KEY: NEW_KEY, STUDENT_PII_ENCRYPTION_KEY_OLD: KEY } };
  const found = await call(clientPrivacy, { action: 'find', query: 'בדיקה אטום' }, later);
  assert.deepEqual(found.body.clients.map((row) => [row.student_id, row.privacy_state]), [[client.studentId, 'sealed']]);
  const recovered = await recover(client, later);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.headers['Cache-Control'], 'no-store');
  assertOriginal(recovered.body, client.original);
  assert.deepEqual(await stored(client), rows, 'recovery changed a row');

  const audit = await auditRows(client.studentId);
  assert.deepEqual(audit.map((row) => row.event_type).sort(), ['client.sealed_details_recovered', 'student.pseudonymized']);
  assert.equal(audit.find((row) => row.event_type === 'client.sealed_details_recovered').details.legal_basis, 'Court order 12345-06-26');
  for (const value of [...PERSONAL, 'אטום']) assert.ok(!JSON.stringify(audit).includes(value), `${value} is in the audit log`);

  expectAnswer(await seal(client), 409, 'already_anonymized');
});

const SECRET = 'תוכן רגיש';

/** A form that was edited, a document, a waiting list entry, an import row and an email about the client. */
async function seedRecords(client) {
  const own = { org_id: org.orgId };
  const [service] = await insertRows('Services', [{ ...own, name: `רכיבה ${client.studentId}`, duration_minutes: 45 }]);
  const [employee] = await insertRows('Employees', [{ ...own, employee_id: client.studentId.slice(0, 12), first_name: 'מדריך', last_name: 'בדיקה', is_active: true }]);
  const [lesson] = await insertRows('lesson_instances', [{
    ...own, datetime_start: '2025-03-04T09:00:00Z', duration_minutes: 45, instructor_employee_id: employee.id, service_id: service.id,
    status: 'completed', documentation_status: 'documented', created_source: 'one_time',
  }]);
  const both = { ...own, client_profile_id: client.profileId, student_id: client.studentId };
  const [participant] = await insertRows('lesson_participants', [{ ...both, lesson_instance_id: lesson.id, participant_status: 'attended' }]);
  const [form] = await insertRows('forms', [{ ...own, name: 'טופס', form_schema: [] }]);
  const [report] = await insertRows('form_submissions', [{
    ...both, form_id: form.id, lesson_participant_id: participant.id, answers: { q1: `${SECRET} א` }, otp_metadata: { to: PHONE }, metadata: { notes: SECRET },
  }]);
  const { error } = await admin.from('form_submissions').update({ answers: { q1: `${SECRET} ב` } }).eq('id', report.id);
  if (error) throw error;
  const [document] = await insertRows('Documents', [{
    ...own, entity_type: 'student', entity_id: client.studentId, name: `${SECRET}.pdf`, original_name: `${SECRET}.pdf`, path: 'managed/x/file.pdf', storage_provider: 'managed',
  }]);
  await insertRows('waiting_list_entries', [{ ...both, desired_service_id: service.id, notes: SECRET }]);
  await insertRows('email_log', [
    { ...own, email_type: 'required_form', to_email: client.original.profile.email, subject: SECRET, status: 'sent' },
    { ...own, email_type: 'required_form', to_email: 'someone-else@example.test', subject: 'אחר', status: 'sent' },
  ]);
  const [workspace] = await insertRows('import_workspaces', [{ ...own, name: 'ייבוא' }]);
  const [row] = await insertRows('import_rows', [{ ...own, workspace_id: workspace.id, source_reference: 'r', row_index: 1, raw_data: { name: SECRET } }]);
  const [candidate] = await insertRows('import_candidates', [{ ...own, workspace_id: workspace.id, entity_type: 'customer', import_key: 'k', source_row_id: row.id, candidate_data: { name: SECRET } }]);
  await insertRows('import_commit_ledger', [{ ...own, workspace_id: workspace.id, candidate_id: candidate.id, live_resource_type: 'client_profiles', live_resource_id: client.profileId, action_taken: 'create' }]);
  return { report, document };
}

it('the forms, documents, history, waiting list, import and emails of the client are sealed too, and come back', async () => {
  const client = await seedClient('מלא');
  const { report, document } = await seedRecords(client);
  const sealed = await seal(client);
  assert.equal(sealed.status, 200, JSON.stringify(sealed.body));

  const tables = ['form_submissions', 'Documents', 'waiting_list_entries', 'history_log', 'import_candidates', 'import_rows', 'email_log', 'sealed_client_records'];
  const content = JSON.stringify(await Promise.all(tables.map((table) => rowsOf(table, org.orgId))));
  for (const value of [SECRET, PHONE]) assert.ok(!content.includes(value), `${value} is still readable`);
  assert.ok(content.includes('someone-else@example.test'), 'an email to someone else was sealed');
  const history = await rowsOf('history_log', org.orgId, { entity_table: 'form_submissions', entity_id: report.id });
  assert.ok(history.length >= 2 && history.every((row) => row.old_values === null && row.new_values === null));

  const [access] = await Promise.all([checkDocumentAccess(admin, {
    orgId: org.orgId, userId: org.userId, role: 'admin', entityType: 'student', entityId: client.studentId, action: 'open',
  })]);
  assert.deepEqual([access.status, access.code], [403, 'client_sealed']);

  const { details } = (await recover(client)).body;
  assert.deepEqual(details.records.form_submissions.map((row) => row.values.answers), [{ q1: `${SECRET} ב` }]);
  assert.deepEqual(details.records.history_log.map((row) => row.values.old_values.answers), [{ q1: `${SECRET} א` }]);
  assert.deepEqual(details.records.import_rows.map((row) => row.values.raw_data), [{ name: SECRET }]);
  assert.deepEqual(details.records.email_log.map((row) => row.values.subject), [SECRET]);
  assert.deepEqual(details.files.map((file) => [file.id, file.name]), [[document.id, `${SECRET}.pdf`]]);
  expectAnswer(await seal(client), 409, 'already_anonymized');
});

it('recovery needs a written legal basis and the right key', async () => {
  const client = await seedClient('מפתח');
  expectAnswer(await recover(client), 409, 'client_not_sealed');
  assert.equal((await seal(client)).status, 200);
  expectAnswer(await recover(client, {}, ''), 400, 'legal_basis_required');
  expectAnswer(await call(clientPrivacy, { action: 'recover', student_id: client.studentId, legal_basis: 'Request 12345' }), 400, 'requested_by_required');
  expectAnswer(await recover(client, {}, `order about ${IDENTITY}`), 400, 'reason_has_personal_details');
  expectAnswer(await recover(client, { env: { STUDENT_PII_ENCRYPTION_KEY: NEW_KEY } }), 500, 'pii_key_missing');
  expectAnswer(await recover(client, { env: { STUDENT_PII_ENCRYPTION_KEY: '' } }), 500, 'pii_key_not_configured');
  assert.ok(!(await auditRows(client.studentId)).some((row) => row.event_type === 'client.sealed_details_recovered'));
});

it('nothing is sealed without a key, for an active client, or by someone else', async () => {
  const client = await seedClient('פתוח');
  const before = await stored(client);
  expectAnswer(await seal(client, { env: { STUDENT_PII_ENCRYPTION_KEY: '' } }), 500, 'pii_key_not_configured');
  expectAnswer(await seal(await seedClient('פעיל', { active: true })), 409, 'student_is_active');
  assert.equal((await seal(client, { as: org })).status, 403);
  assert.equal((await recover(client, { as: org })).status, 403);
  assert.deepEqual(await stored(client), before);
});

it('a sealing that fails in the middle writes nothing', async () => {
  const client = await seedClient('שלם');
  const before = await stored(client);
  const row = (table, source, fields, extra = {}) => ({
    table, id: source.id, sealed: 'k1:x:y:z:w',
    expected: { pii_encrypted_data: null, ...Object.fromEntries(fields.map((field) => [field, source[field]])), ...extra },
  });
  const { error } = await admin.rpc('seal_client_pii', {
    p_org_id: org.orgId, p_student_id: client.studentId, p_client_profile_id: client.profileId,
    p_rows: [
      row('students', before.student, ['notes_internal', 'medical_provider', 'medical_flags', 'metadata']),
      row('client_profiles', before.profile, ['identity_number', 'phone', 'email', 'date_of_birth', 'safety_note', 'metadata']),
      // The guardian was edited after it was read.
      row('guardians', before.guardian, ['phone', 'email', 'metadata'], { phone: '+972500000099' }),
    ],
  });
  assert.equal(error?.message, 'seal_conflict');
  assert.deepEqual(await stored(client), before);
});

it('a client that was left half sealed is completed by sealing again', async () => {
  const client = await seedClient('חצי');
  const { error } = await admin.from('students').update({ privacy_status: 'anonymized' }).eq('id', client.studentId);
  if (error) throw error;
  assert.equal((await seal(client)).status, 200);
  assert.equal((await stored(client)).profile.identity_number, null);
  assertOriginal((await recover(client)).body, client.original);
});

it('a guardian of another client stays readable', async () => {
  const client = await seedClient('אח');
  const sibling = await seedClient('אחות');
  await insertRows('client_guardians', [{ org_id: org.orgId, client_profile_id: sibling.profileId, guardian_id: client.guardianId, relationship: 'mother' }]);
  const sealed = await seal(client);
  assert.deepEqual(sealed.body.guardians_skipped.map((guardian) => guardian.guardian_id), [client.guardianId]);
  assert.equal((await stored(client)).guardian.phone, GUARDIAN_PHONE);
});

it('a legal hold stops the sealing and the deletion of the whole org', async () => {
  const client = await seedClient('עצירה');
  const orgName = (await admin.from('organizations').select('name').eq('id', org.orgId).single()).data.name;
  const prepare = () => call(preparePurge, { force_skip_backup_check: true });
  const execute = (plan) => call(executePurge, { plan_id: plan.plan_id, challenge: plan.challenge, org_name_confirm: orgName, reason: 'test', departure: { kind: 'not_a_farm' } });

  const planBeforeHold = await prepare();
  assert.equal(planBeforeHold.status, 200, JSON.stringify(planBeforeHold.body));
  const placed = await hold(client, 'place_hold');
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  expectAnswer(await hold(client, 'place_hold'), 409, 'legal_hold_active');
  expectAnswer(await seal(client), 409, 'legal_hold_active');

  const blocked = await execute(planBeforeHold.body);
  assert.notEqual(blocked.status, 200);
  assert.match(JSON.stringify(blocked.body), /C8_LEGAL_HOLD/);
  const refusedPlan = await prepare();
  assert.notEqual(refusedPlan.status, 200);
  assert.match(JSON.stringify(refusedPlan.body), /C8_LEGAL_HOLD/);
  assert.equal((await stored(client)).profile.phone, PHONE, 'the org lost rows');

  assert.equal((await hold(client, 'release_hold')).status, 200);
  expectAnswer(await hold(client, 'release_hold'), 409, 'no_legal_hold');
  assert.deepEqual((await auditRows(client.profileId)).map((row) => [row.event_type, row.details.reason]).sort(), [
    ['client.legal_hold_placed', 'claim 7'], ['client.legal_hold_released', 'claim 7'],
  ]);
  assert.equal((await seal(client)).status, 200);
});
