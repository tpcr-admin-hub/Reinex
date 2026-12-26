/* eslint-env node */
/**
 * The nightly deletion of clients whose retention period ended, against a real database: who is due,
 * what is deleted with them, and what stays.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, it } from 'node:test';

import { deleteExpiredClients } from '../../api/_shared/client-retention.js';
import { PURGE_MANIFEST } from '../../api/org-purge/purge-manifest.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, cleanup, insertRows, rowsOf, seedOrg } from './students-fixture.js';

const YEAR = new Date().getUTCFullYear();
/** An instant in the middle of a year, so no zone changes the year. */
const inYear = (year) => `${year}-06-15T09:00:00Z`;

let org;
let service;
let instructor;

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('client-retention');
  [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה', duration_minutes: 45 }]);
  [instructor] = await insertRows('Employees', [{ org_id: org.orgId, employee_id: `ret-${org.orgId.slice(0, 8)}`, first_name: 'מדריך', last_name: 'בדיקה', is_active: true }]);
});

async function seedClient(name, { created = YEAR - 12, born = '1980-01-01', hold = null } = {}) {
  const [profile] = await insertRows('client_profiles', [{
    org_id: org.orgId, first_name: name, last_name: 'שמירה', date_of_birth: born, legal_hold_at: hold, created_at: inYear(created),
  }]);
  const [student] = await insertRows('students', [{ org_id: org.orgId, client_profile_id: profile.id, created_at: inYear(created) }]);
  return { profileId: profile.id, studentId: student.id };
}

async function seedLesson(year, clients) {
  const [lesson] = await insertRows('lesson_instances', [{
    org_id: org.orgId, datetime_start: inYear(year), duration_minutes: 45, instructor_employee_id: instructor.id,
    service_id: service.id, status: 'completed', documentation_status: 'documented', created_source: 'one_time',
  }]);
  const participants = await insertRows('lesson_participants', clients.map((client) => ({
    org_id: org.orgId, lesson_instance_id: lesson.id, client_profile_id: client.profileId, student_id: client.studentId, participant_status: 'attended',
  })));
  return { id: lesson.id, participants };
}

/** A row in every other table that can hold something about a client, dated before the period. */
async function seedRecords(client, lesson, templateMates) {
  const at = inYear(YEAR - 10);
  const own = { org_id: org.orgId };
  const both = { ...own, client_profile_id: client.profileId, student_id: client.studentId };
  const participant = lesson.participants[0].id;
  const [form] = await insertRows('forms', [{ ...own, name: 'טופס', form_schema: [] }]);
  const [submission] = await insertRows('form_submissions', [{ ...both, form_id: form.id, answers: { note: 'PRIVATE' }, otp_metadata: {}, submitted_at: at, lesson_participant_id: participant }]);
  await insertRows('waiting_list_entries', [{ ...both, desired_service_id: service.id, latest_submission_id: submission.id, notes: 'PRIVATE', created_at: at }]);
  await insertRows('otp_challenges', [{ ...both, channel: 'whatsapp', destination: 'PRIVATE', token_hash: 'x', expires_at: at }]);
  const [account] = await insertRows('ledger_accounts', [{ ...own, account_type: 'student', student_id: client.studentId, client_profile_id: client.profileId, created_at: at }]);
  await insertRows('ledger_transactions', [{ ...both, ledger_account_id: account.id, amount: 15000, direction: 'DEBIT', effective_at: at, created_at: at, lesson_instance_id: lesson.id, lesson_participant_id: participant }]);
  const [provider] = await insertRows('hmo_providers', [{ ...own, name: 'קופה' }]);
  const [track] = await insertRows('hmo_provider_tracks', [{ ...own, provider_id: provider.id, name: 'מסלול' }]);
  const [authorization] = await insertRows('hmo_authorizations', [{
    ...own, student_id: client.studentId, service_id: service.id, provider_id: provider.id, provider_track_id: track.id,
    valid_from: at.slice(0, 10), expires_at: at.slice(0, 10), contracted_rate_amount: 1, authorized_lessons: 1, post_coverage_policy: 'service_default', created_at: at,
  }]);
  await insertRows('insurance_submissions', [{ ...own, lesson_participant_id: participant, hmo_authorization_id: authorization.id, submitted_at: at, created_at: at }]);
  const template = (studentId) => ({
    ...own, student_id: studentId, instructor_employee_id: instructor.id, service_id: service.id, day_of_week: 'sunday',
    time_of_day: '10:00', duration_minutes: 45, valid_from: at.slice(0, 10), is_active: false, notes_internal: 'PRIVATE', created_at: at,
  });
  const [, group] = await insertRows('lesson_templates', [template(client.studentId), template(client.studentId)]);
  await insertRows('lesson_template_participants', [client, ...templateMates].map((mate) => ({ ...own, template_id: group.id, student_id: mate.studentId })));
  await insertRows('sealed_client_records', [{ ...own, client_profile_id: client.profileId, source_table: 'form_submissions', source_id: submission.id, sealed: 'PRIVATE' }]);
  const [workspace] = await insertRows('import_workspaces', [{ ...own, name: 'ייבוא' }]);
  const [row] = await insertRows('import_rows', [{ ...own, workspace_id: workspace.id, source_reference: 'r', row_index: 1, raw_data: { name: 'PRIVATE' } }]);
  const [candidate] = await insertRows('import_candidates', [{ ...own, workspace_id: workspace.id, entity_type: 'customer', import_key: 'k', source_row_id: row.id, candidate_data: { name: 'PRIVATE' } }]);
  await insertRows('import_commit_ledger', [{ ...own, workspace_id: workspace.id, candidate_id: candidate.id, live_resource_type: 'client_profile', live_resource_id: client.profileId, action_taken: 'create' }]);
  return { groupTemplateId: group.id };
}

const deleteAfter = async (client) => {
  const { data, error } = await admin.rpc('client_delete_after', { p_org_id: org.orgId, p_client_profile_id: client.profileId });
  assert.ifError(error);
  return data;
};
const exists = async (client) => (await rowsOf('client_profiles', org.orgId, { id: client.profileId })).length === 1;
const deleteNow = async (client) => {
  const { data, error } = await admin.rpc('delete_expired_client', { p_org_id: org.orgId, p_client_profile_id: client.profileId });
  assert.ifError(error);
  return data;
};

it('the period is 8 years after the year of the last activity, or age 26, whichever is later', async () => {
  const adult = await seedClient('מבוגר');
  assert.equal(await deleteAfter(adult), `${YEAR - 4}-12-31`);
  await seedLesson(YEAR - 9, [adult]);
  assert.equal(await deleteAfter(adult), `${YEAR - 1}-12-31`);
  await insertRows('client_settings_history', [{
    org_id: org.orgId, client_profile_id: adult.profileId, setting_key: 'status', settings_value: 'inactive',
    effective_date: `${YEAR - 8}-02-01`, created_at: inYear(YEAR - 9),
  }]);
  assert.equal(await deleteAfter(adult), `${YEAR}-12-31`);

  const child = await seedClient('ילד', { born: `${YEAR - 20}-03-04` });
  assert.equal(await deleteAfter(child), `${YEAR + 6}-03-04`);
  const unknown = await seedClient('בלי תאריך', { born: null });
  assert.equal(await deleteAfter(unknown), `${YEAR + 14}-06-15`);
});

it('a sealed minor keeps the period without keeping the birth date', async () => {
  const child = await seedClient('אטום', { born: `${YEAR - 20}-03-04` });
  const [profile] = await rowsOf('client_profiles', org.orgId, { id: child.profileId });
  const { error } = await admin.rpc('seal_client_pii', {
    p_org_id: org.orgId, p_student_id: child.studentId, p_client_profile_id: child.profileId,
    p_rows: [{
      table: 'client_profiles', id: child.profileId, sealed: 'cipher',
      expected: { identity_number: null, phone: null, email: null, date_of_birth: profile.date_of_birth, safety_note: null, metadata: null, pii_encrypted_data: null },
    }],
  });
  assert.ifError(error);
  const [sealed] = await rowsOf('client_profiles', org.orgId, { id: child.profileId });
  assert.equal(sealed.date_of_birth, null);
  assert.equal(await deleteAfter(child), `${YEAR + 6}-12-31`);
});

it('a template that still runs is activity today, whatever the dates say', async () => {
  const client = await seedClient('קבוע');
  await insertRows('lesson_templates', [{
    org_id: org.orgId, student_id: client.studentId, instructor_employee_id: instructor.id, service_id: service.id,
    day_of_week: 'sunday', time_of_day: '10:00', duration_minutes: 45, valid_from: `${YEAR - 12}-01-01`, is_active: true, created_at: inYear(YEAR - 12),
  }]);
  assert.equal(await deleteAfter(client), `${YEAR + 8}-12-31`);
  assert.deepEqual(await deleteNow(client), { deleted: false, reason: 'period_not_over' });
});

it('the nightly run deletes a client who is due with everything about them, and nothing of anyone else', async () => {
  const gone = await seedClient('נמחק');
  const stays = await seedClient('נשאר', { created: YEAR - 2 });
  const held = await seedClient('עצירה', { hold: new Date().toISOString() });
  const own = await seedLesson(YEAR - 10, [gone]);
  const shared = await seedLesson(YEAR - 10, [gone, stays]);
  const [ownGuardian, sharedGuardian] = await insertRows('guardians', ['אם', 'אב'].map((name) => ({ org_id: org.orgId, first_name: name, last_name: 'שמירה', phone: '0500000000' })));
  await insertRows('client_guardians', [
    { org_id: org.orgId, client_profile_id: gone.profileId, guardian_id: ownGuardian.id, relationship: 'mother' },
    { org_id: org.orgId, client_profile_id: gone.profileId, guardian_id: sharedGuardian.id, relationship: 'father' },
    { org_id: org.orgId, client_profile_id: stays.profileId, guardian_id: sharedGuardian.id, relationship: 'father' },
  ]);
  const document = (entityId, name, provider) => ({
    org_id: org.orgId, entity_type: 'student', entity_id: entityId, name, original_name: name,
    path: `managed/${org.orgId}/${name}`, storage_provider: provider, uploaded_at: inYear(YEAR - 10),
  });
  await insertRows('Documents', [
    document(gone.studentId, 'gone.pdf', 'managed'), document(gone.studentId, 'no-provider.pdf', null), document(gone.studentId, 'own-storage.pdf', 'byos'), document(stays.studentId, 'stays.pdf', 'managed'),
  ]);

  const { groupTemplateId } = await seedRecords(gone, own, [stays]);

  // First night: storage is down. Nothing of the client is deleted.
  const failing = await deleteExpiredClients(admin, { delete: async () => { throw new Error('storage down'); } });
  assert.deepEqual(failing.errors.filter((row) => row.clientProfileId === gone.profileId).map((row) => row.stage), ['client_retention_files']);
  assert.ok(await exists(gone));

  const files = [];
  const night = await deleteExpiredClients(admin, { delete: async (path) => { files.push(path); } });
  assert.deepEqual(night.errors, []);
  assert.deepEqual(files.sort(), ['gone.pdf', 'no-provider.pdf'].map((name) => `managed/${org.orgId}/${name}`));
  assert.deepEqual([await exists(gone), await exists(stays), await exists(held)], [false, true, true]);

  const [students, lessons, participants, guardians, documents, history, audit] = await Promise.all([
    rowsOf('students', org.orgId, { id: gone.studentId }),
    rowsOf('lesson_instances', org.orgId),
    rowsOf('lesson_participants', org.orgId),
    rowsOf('guardians', org.orgId),
    rowsOf('Documents', org.orgId),
    rowsOf('history_log', org.orgId),
    rowsOf('audit_log', org.orgId, { event_type: 'client.retention_deleted', resource_id: gone.profileId }),
  ]);
  assert.deepEqual(students, []);
  assert.ok(!lessons.some((row) => row.id === own.id) && lessons.some((row) => row.id === shared.id));
  assert.deepEqual(participants.filter((row) => row.lesson_instance_id === shared.id).map((row) => row.client_profile_id), [stays.profileId]);
  assert.deepEqual(guardians.map((row) => row.id), [sharedGuardian.id]);
  assert.deepEqual(documents.map((row) => row.name), ['stays.pdf']);
  const text = JSON.stringify(history);
  for (const id of [gone.profileId, gone.studentId, own.id, own.participants[0].id]) assert.ok(!text.includes(id), `${id} is still in the history`);
  assert.ok(text.includes(shared.id));
  const templates = await rowsOf('lesson_templates', org.orgId, { id: groupTemplateId });
  assert.deepEqual(templates.map((row) => [row.student_id, row.notes_internal]), [[null, null]]);

  // Every table of the org: nothing names the client or keeps what was written about them.
  const tables = [...new Set([...PURGE_MANIFEST.map((entry) => entry.table), 'history_log'])];
  assert.ok(tables.length > 25);
  for (const table of tables) {
    const { data, error } = await admin.from(table).select('*').eq('org_id', org.orgId);
    if (error) { assert.match(error.message, /org_id does not exist/, table); continue; }
    const content = JSON.stringify(data);
    for (const trace of [gone.profileId, gone.studentId, 'PRIVATE']) assert.ok(!content.includes(trace), `${table} still holds ${trace}`);
  }
  assert.equal(audit.length, 1);
  assert.equal(audit[0].details.kept_until, `${YEAR - 2}-12-31`);
  assert.ok(!JSON.stringify(audit).includes('נמחק'));

  assert.deepEqual(await deleteNow(held), { deleted: false, reason: 'legal_hold_active' });
  assert.deepEqual(await deleteNow({ profileId: crypto.randomUUID() }), { deleted: false, reason: 'client_not_found' });
});

it('a hold set while the nightly run works keeps the files of that client', async () => {
  const first = await seedClient('ראשון');
  const later = await seedClient('מאוחר', { created: YEAR - 11 });
  await insertRows('Documents', [first, later].map((client, index) => ({
    org_id: org.orgId, entity_type: 'student', entity_id: client.studentId, name: `${index}.pdf`, original_name: `${index}.pdf`,
    path: `managed/${org.orgId}/${index}.pdf`, storage_provider: 'managed', uploaded_at: inYear(YEAR - 10),
  })));
  const files = [];
  const night = await deleteExpiredClients(admin, {
    delete: async (path) => {
      files.push(path);
      const { error } = await admin.from('client_profiles').update({ legal_hold_at: new Date().toISOString() }).eq('id', later.profileId);
      assert.ifError(error);
    },
  });
  assert.deepEqual(night.errors, []);
  assert.deepEqual(files, [`managed/${org.orgId}/0.pdf`]);
  assert.deepEqual([await exists(first), await exists(later)], [false, true]);
});

it('the log of sent emails is kept for 24 months', async () => {
  const email = (year) => ({ email_type: 'invitation', to_email: `y${year}@example.test`, status: 'sent', org_id: org.orgId, sent_at: inYear(year) });
  await insertRows('email_log', [email(YEAR - 3), email(YEAR)]);
  const { error } = await admin.rpc('purge_expired_email_log');
  assert.ifError(error);
  assert.deepEqual((await rowsOf('email_log', org.orgId)).map((row) => row.to_email), [`y${YEAR}@example.test`]);
});
