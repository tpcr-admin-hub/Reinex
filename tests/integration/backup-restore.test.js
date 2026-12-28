/* eslint-env node */
/**
 * Backup and restore against a real database (local Supabase stack).
 *
 * Seeds an org with rows in every tenant table, 1,100 lessons among them, a service with a report form
 * and a session report on a participant. Then, through the code api/backup, api/restore and
 * api/system-admin-backups run:
 *   - backs it up, purges the org, deletes one of its users, restores it, and compares every row of
 *     every table with what was there;
 *   - checks that a restore over existing data is refused, or replaces it after storing a copy;
 *   - checks that a restore that fails is reported and recorded as failed, and leaves other orgs alone.
 * There the storage is a Map. The last part runs the endpoints themselves, with the real storage driver
 * against an in-memory S3 server.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { executePhases } from '../../api/org-purge/execute-phases.js';
import { createActorClient, historyLogDeleteOptions } from '../../api/_shared/history-actor.js';
import { EXPORT_TABLES, createVerifiedBackup, decryptBackup, encryptBackup } from '../../api/_shared/backup-utils.js';
import { buildBackupFilename } from '../../api/_shared/backup-history.js';
import { restoreOrgBackup } from '../../api/_shared/backup-restore.js';
import { readAllOrgRows, tablePrimaryKey } from '../../api/_shared/org-table-reader.js';
import backupRun from '../../api/backup/index.js';
import restoreEndpoint from '../../api/restore/index.js';
import { startLocalS3Server } from '../support/local-s3-server.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const LESSONS = 1100;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('backup-restore deletes data; it runs only against a local Supabase stack.');
  process.exit(1);
}

const config = { supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY };
const admin = createActorClient(config, { system: 'test_seed' });
const restoreClient = createActorClient(config, { system: 'restore' }, historyLogDeleteOptions('restore'));
const purgeClient = createActorClient(config, { system: 'test_seed' }, historyLogDeleteOptions('org_purge'));
const env = { BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') };

const files = new Map();
const storageDriver = {
  upload: async (key, content) => { files.set(key, content); },
  getFile: async (key) => files.get(key),
  exists: async (key) => ({ exists: files.has(key) }),
};

const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

async function createUser(label, password = crypto.randomBytes(12).toString('hex')) {
  const { data, error } = await admin.auth.admin.createUser({
    email: `backup-${label}-${RUN_ID}@test.local`, password, email_confirm: true,
  });
  if (error) throw new Error(`create user failed: ${error.message}`);
  cleanup.userIds.push(data.user.id);
  return data.user.id;
}

async function createOrg(label, userId, columns = {}) {
  const { data, error } = await admin.from('organizations')
    .insert({ name: `backup-${label} ${RUN_ID}`, slug: `backup-${label}-${RUN_ID}`, created_by: userId, ...columns }).select('id').single();
  if (error) throw new Error(`create org failed: ${error.message}`);
  cleanup.orgIds.push(data.id);
  return data.id;
}

/** Inserts rows into the org and returns the first one. */
async function add(orgId, table, ...rows) {
  const { data, error } = await admin.from(table).insert(rows.map((row) => ({ org_id: orgId, ...row }))).select('*');
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data[0];
}

async function seedOrg(orgId, { staying, leaving }) {
  const put = (table, ...rows) => add(orgId, table, ...rows);
  await put('Settings', { key: 'a_setting', settings_value: { text: 'שלום "עולם"' } });
  const form = await put('forms', { name: 'דוח', form_usage: 'session_report', form_schema: { sections: [] }, created_by: leaving });
  const block = await put('shared_form_blocks', { block_type: 'text', name: 'בלוק', created_by: staying });
  await put('form_shared_block_links', { form_id: form.id, shared_block_id: block.id, section_id: 's', item_id: 'i' });
  const service = await put('Services', { name: 'רכיבה', duration_minutes: 45, report_form_id: form.id });
  await put('service_price_history', { service_id: service.id, effective_date: '2000-01-01', amount: 18000, created_by: leaving });

  const employee = await put('Employees', { first_name: 'צוות', last_name: 'בדיקה', employee_id: `e-${RUN_ID}`, user_id: leaving });
  const ofEmployee = { employee_id: employee.id };
  await put('SettingsHistory',
    { key: 'policy', effective_date: '2000-01-01', settings_value: { on: true }, created_by: staying },
    { ...ofEmployee, key: 'policy', effective_date: '2027-01-01', settings_value: { on: false }, created_by: leaving });
  await put('RateHistory', { ...ofEmployee, service_id: service.id, pay_basis: 'lesson_flat', rate: 9000, effective_date: '2026-01-01' });
  await put('instructor_profiles', { ...ofEmployee, break_time_minutes: 15 });
  await put('instructor_service_capabilities', { ...ofEmployee, service_id: service.id, max_students: 2 });
  const ofInstructor = { instructor_employee_id: employee.id };
  const breakTemplate = await put('instructor_break_templates', { ...ofInstructor, day_of_week: 'sunday', time_of_day: '10:00', duration_minutes: 15 });
  await put('instructor_breaks', {
    ...ofInstructor, datetime_start: '2027-01-03T08:00:00Z', duration_minutes: 15, break_template_id: breakTemplate.id, created_by: leaving,
  });
  await put('employee_attendance_records', { ...ofEmployee, attendance_date: '2027-01-03', status: 'present' });
  await put('finance_corrections', { ...ofEmployee, correction_type: 'bonus', amount: 5000, effective_date: '2027-01-03' });
  const leave = await put('employee_leave_entries', { ...ofEmployee, leave_type: 'employee_paid', start_date: '2027-01-04', end_date: '2027-01-04' });
  const leaveDay = await put('employee_leave_days', { ...ofEmployee, leave_entry_id: leave.id, leave_date: '2027-01-04', leave_type: 'employee_paid' });
  await put('employee_leave_balance_events', {
    ...ofEmployee, leave_entry_id: leave.id, leave_day_id: leaveDay.id, event_type: 'usage', quantity_days: -0.5, effective_date: '2027-01-04',
  });

  const client = await put('client_profiles', { first_name: 'לקוח', last_name: RUN_ID });
  const ofClient = { client_profile_id: client.id };
  const guardian = await put('guardians', { first_name: 'הורה' });
  await put('client_guardians', { ...ofClient, guardian_id: guardian.id, relationship: 'mother' });
  await put('client_settings_history', { ...ofClient, setting_key: 'price', effective_date: '2027-01-01', settings_value: { amount: 15000 } });
  const student = await put('students', ofClient);
  const ofStudent = { ...ofClient, student_id: student.id };
  await put('otp_challenges', { ...ofStudent, channel: 'email', destination: 'x@test.local', token_hash: 'h', expires_at: '2027-01-01T00:00:00Z' });
  await put('Documents', { entity_type: 'student', entity_id: student.id, name: 'מסמך', original_name: 'a.pdf', path: 'managed/a.pdf', size: 12 });

  const provider = await put('hmo_providers', { name: 'קופה' });
  const track = await put('hmo_provider_tracks', { provider_id: provider.id, service_id: service.id, name: 'מסלול' });
  await put('hmo_track_price_history', { track_id: track.id, effective_date: '2000-01-01', customer_charge_amount: 4500, insurer_claim_amount: 5000 });
  await put('hmo_month_closures', { hmo_provider_id: provider.id, service_month: '2027-01-01', gap_amount: 100, reason: 'פער', closed_by: staying });
  const authorization = await put('hmo_authorizations', {
    student_id: student.id, service_id: service.id, provider_id: provider.id, provider_track_id: track.id,
    authorized_lessons: 5, valid_from: '2027-01-01',
  });

  const template = await put('lesson_templates', {
    ...ofInstructor, student_id: student.id, service_id: service.id, day_of_week: 'sunday', time_of_day: '09:00', duration_minutes: 45, valid_from: '2024-01-01',
  });
  await put('lesson_template_participants', { template_id: template.id, student_id: student.id });
  const override = await put('lesson_template_overrides', { template_id: template.id, target_date: '2027-01-10', override_type: 'cancel' });
  const lessons = Array.from({ length: LESSONS }, (_, index) => ({
    id: crypto.randomUUID(), ...ofInstructor, service_id: service.id, template_id: template.id, applied_override_id: index === 0 ? override.id : null,
    datetime_start: new Date(Date.UTC(2024, 0, 1 + index, 8)).toISOString(), duration_minutes: 45,
    status: 'completed', created_source: 'weekly_generation', created_by: index % 2 ? staying : leaving,
  }));
  const participants = lessons.map((lesson, index) => ({
    id: crypto.randomUUID(), ...ofStudent, lesson_instance_id: lesson.id, participant_status: 'attended',
    charge_waived_at: index === 1 ? '2027-01-01T00:00:00Z' : null, charge_waived_by: index === 1 ? leaving : null,
  }));
  for (let from = 0; from < LESSONS; from += 500) await put('lesson_instances', ...lessons.slice(from, from + 500));
  for (let from = 0; from < LESSONS; from += 500) await put('lesson_participants', ...participants.slice(from, from + 500));

  const report = await put('form_submissions', {
    ...ofClient, form_id: form.id, student_id: student.id, answers: { q: 'תשובה' }, otp_metadata: {}, service_id: service.id,
    lesson_participant_id: participants[0].id, submitted_by_guardian_id: guardian.id, is_legacy: false,
  });
  const waiting = await put('waiting_list_entries', { ...ofStudent, desired_service_id: service.id, latest_submission_id: report.id, accepts_one_off: true });
  await put('one_off_offer_contacts', { waiting_list_entry_id: waiting.id, instructor_employee_id: lessons[0].instructor_employee_id, offered_start: '2026-02-01T08:00:00Z', outcome: 'no_answer', created_by: leaving });
  await put('insurance_submissions', {
    lesson_participant_id: participants[0].id, hmo_authorization_id: authorization.id, created_by: leaving,
  });
  const account = await put('ledger_accounts', { account_type: 'client_profile', ...ofClient });
  await put('ledger_transactions', {
    ...ofStudent, amount: 18000, direction: 'CREDIT', effective_at: '2027-01-01T00:00:00Z', ledger_account_id: account.id,
  });

  await put('sealed_client_records', { client_profile_id: client.id, source_table: 'form_submissions', source_id: report.id, sealed: 'x' });

  const workspace = await put('import_workspaces', { name: 'ייבוא' });
  const ofWorkspace = { workspace_id: workspace.id };
  const row = await put('import_rows', { ...ofWorkspace, source_reference: 'a.csv', row_index: 0, raw_data: { a: 1 } });
  // The first key read references the second, so the reference cannot be written with the row.
  const [firstId, secondId] = [crypto.randomUUID(), crypto.randomUUID()].sort();
  await put('import_candidates', { ...ofWorkspace, id: secondId, entity_type: 'customer', import_key: 'b', source_row_id: row.id });
  await put('import_candidates', { ...ofWorkspace, id: firstId, entity_type: 'student_note', import_key: 'a', depends_on_candidate_id: secondId });
  await put('import_commit_ledger', {
    ...ofWorkspace, candidate_id: secondId, live_resource_type: 'client_profiles', live_resource_id: client.id, action_taken: 'create',
  });
  // The seed's own trigger rows fill history_log.
}

async function snapshot(orgId) {
  const tables = {};
  for (const table of EXPORT_TABLES) {
    const rows = await readAllOrgRows(admin, table, orgId);
    tables[table] = new Map(rows.map((row) => [row[tablePrimaryKey(table)], row]));
  }
  return tables;
}

function assertSameData(actual, expected) {
  for (const table of EXPORT_TABLES) {
    // The restore writes its own rows to history_log beside the restored ones.
    if (table === 'history_log') assert.ok(actual[table].size >= expected[table].size, table);
    else assert.equal(actual[table].size, expected[table].size, `rows of ${table}`);
    for (const [id, row] of expected[table]) {
      assert.deepEqual(actual[table].get(id), row, `${table} ${id}`);
    }
  }
}

async function historyOf(orgId) {
  const { data, error } = await admin.from('organizations').select('backup_history, purged_at').eq('id', orgId).single();
  if (error) throw new Error(error.message);
  return data;
}

describe('backup and restore on a real database (local stack)', () => {
  const seed = {};
  const restore = (options) => restoreOrgBackup({
    supabase: admin, actorClient: restoreClient, storageDriver, env, orgId: seed.orgId, filename: seed.filename, ...options,
  });

  before(async () => {
    seed.staying = await createUser('staying');
    seed.leaving = await createUser('leaving');
    seed.orgId = await createOrg('main', seed.staying);
    seed.otherOrgId = await createOrg('other', seed.staying);
    await seedOrg(seed.orgId, seed);
    seed.otherClient = await add(seed.otherOrgId, 'client_profiles', { first_name: 'אחר', last_name: RUN_ID });
    seed.before = await snapshot(seed.orgId);
    seed.filename = buildBackupFilename(seed.orgId);
    seed.entry = await createVerifiedBackup({ client: admin, storageDriver, env, orgId: seed.orgId, filename: seed.filename });
  });

  it('the seed has a row in every table of the backup, and the backup has every row the database counts', async () => {
    const empty = EXPORT_TABLES.filter((table) => seed.before[table].size === 0);
    assert.deepEqual(empty, []);
    const manifest = await decryptBackup(files.get(seed.filename), env);
    for (const table of EXPORT_TABLES) {
      const { count, error } = await admin.from(table).select('*', { count: 'exact', head: true }).eq('org_id', seed.orgId);
      assert.equal(error, null);
      assert.equal(manifest.tables[table].length, count, table);
    }
    assert.equal(manifest.tables.lesson_instances.length, LESSONS);
    assert.equal(seed.entry.verified, true);
  });

  it('a restore over existing data is refused and changes nothing', async () => {
    await assert.rejects(restore(), (error) => error.code === 'restore_target_not_empty' && error.status === 409 && error.facts.existing_records > LESSONS);
    const now = await snapshot(seed.orgId);
    assertSameData(now, seed.before);
    assert.equal(now.history_log.size, seed.before.history_log.size);
  });

  it('a purged org comes back with every row; authors without a login are emptied and reported', async () => {
    const purge = await executePhases(purgeClient, seed.orgId, 'test org', {}, {
      deleteManagedFiles: async () => ({ prefixes: [], deleted: 0, byosFilesKept: 0, skipped: true, error: null }),
    });
    assert.deepEqual(purge.phaseErrors, []);
    const { error } = await admin.auth.admin.deleteUser(seed.leaving);
    assert.equal(error, null);
    cleanup.userIds = cleanup.userIds.filter((id) => id !== seed.leaving);

    const result = await restore();
    assert.equal(result.replaced, 0);
    assert.equal(result.was_purged, true);
    assert.equal(result.unlinked['lesson_instances.created_by'], LESSONS / 2);
    assert.equal(result.unlinked['lesson_participants.charge_waived_by'], 1);
    assert.equal(result.unlinked['Employees.user_id'], 1);

    const restored = await snapshot(seed.orgId);
    for (const table of EXPORT_TABLES) {
      for (const [id, row] of seed.before[table]) {
        for (const column of ['created_by', 'charge_waived_by']) {
          if (row[column] === seed.leaving) seed.before[table].set(id, { ...seed.before[table].get(id), [column]: null });
        }
      }
    }
    assertSameData(restored, seed.before);

    const org = await historyOf(seed.orgId);
    assert.equal(org.purged_at, null, 'the nightly run backs the org up again');
    assert.equal(org.backup_history.at(-1).type, 'restore');
    assert.equal(org.backup_history.at(-1).status, 'completed');
  });

  it('a failed table is a failed restore, recorded as failed; the copy taken first has the data it replaced', async () => {
    const added = await add(seed.orgId, 'client_profiles', { first_name: 'חדש', last_name: 'אחרי הגיבוי' });
    const { error } = await admin.from('Services').update({ name: 'שם שהשתנה' }).eq('org_id', seed.orgId);
    assert.equal(error, null);
    // A backup that names a row of another org cannot be written.
    const manifest = await decryptBackup(files.get(seed.filename), env);
    manifest.tables.client_profiles[0].id = seed.otherClient.id;
    const brokenFile = buildBackupFilename(seed.orgId, new Date('2020-01-01T00:00:00Z'));
    files.set(brokenFile, await encryptBackup(manifest, env));

    await assert.rejects(
      restore({ replaceExisting: true, filename: brokenFile }),
      (failure) => failure.code === 'restore_incomplete' && failure.status === 500 && /client_profiles/.test(failure.message),
    );
    const { data } = await admin.from('client_profiles').select('*').eq('id', seed.otherClient.id).single();
    assert.deepEqual(data, seed.otherClient, 'the row stays with its own org');

    const { backup_history: history } = await historyOf(seed.orgId);
    assert.equal(history.at(-1).type, 'restore');
    assert.equal(history.at(-1).status, 'failed');
    const copy = await decryptBackup(files.get(history.at(-1).previous_data_file), env);
    assert.ok(copy.tables.client_profiles.some((row) => row.id === added.id));
    assert.equal(copy.tables.Services[0].name, 'שם שהשתנה');
  });

  it('an explicit replacement repairs the org: only the backup is left, nothing is mixed', async () => {
    const result = await restore({ replaceExisting: true });
    assert.ok(result.replaced > 0);
    assert.ok(files.has(result.previous_data_file));
    assertSameData(await snapshot(seed.orgId), seed.before);
  });
});

describe('the backup and restore endpoints (local stack)', () => {
  const state = {};
  // backup-run goes over orgs in id order: the last ids, and `after` just before them, keep the test
  // away from every other org in the local database.
  const lastId = (suffix) => `ffffffff-ffff-4fff-bfff-${crypto.randomBytes(5).toString('hex')}${suffix}`;
  const call = async (handler, req) => {
    const context = { env: state.env, log: Object.assign(() => {}, { info() {}, warn() {}, error() {} }), invocationId: RUN_ID };
    await handler(context, { method: 'POST', headers: {}, ...req });
    const { status, body } = context.res;
    return { status, body: typeof body === 'string' ? JSON.parse(body) : body };
  };
  const runBackup = (key = 'service-key') => call(backupRun, {
    headers: { 'x-backup-service-key': key }, body: { after: 'ffffffff-ffff-4fff-bfff-000000000000' },
  });

  before(async () => {
    state.s3 = await startLocalS3Server();
    state.env = {
      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, ...env, ...state.s3.env, BACKUP_SERVICE_KEY: 'service-key',
    };
    const password = crypto.randomBytes(12).toString('hex');
    const userId = await createUser('owner', password);
    state.orgId = await createOrg('endpoints', userId, { id: lastId('00'), permissions: { backup_local_enabled: true } });
    state.purgedOrgId = await createOrg('purged', userId, { id: lastId('ff'), purged_at: '2026-01-01T00:00:00Z' });
    await add(state.orgId, 'org_memberships', { user_id: userId, role: 'owner' });
    await add(state.orgId, 'client_profiles', { first_name: 'לקוח', last_name: RUN_ID });

    const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { apikey: SUPABASE_ANON_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ email: `backup-owner-${RUN_ID}@test.local`, password }),
    });
    state.token = (await response.json()).access_token;
    assert.ok(state.token);
  });
  after(() => state.s3.close());

  it('backup-run refuses a wrong key', async () => {
    assert.equal((await runBackup('wrong')).status, 401);
    assert.equal(state.s3.files.size, 0);
  });

  it('backup-run stores the org\'s file, records it, and deletes the old files of a purged org and an old dump of a release', async () => {
    const oldFile = `backups/${state.orgId}/2020-01-01.enc`;
    state.s3.files.set(`backups/${state.purgedOrgId}/2025-12-31.enc`, Buffer.from('old'));
    state.s3.files.set(oldFile, Buffer.from('old'));
    state.s3.files.set('database-dumps/2026-01-01-10-00-00-0a1b2c3d.tar.gz.age', Buffer.from('old'));
    const { status, body } = await runBackup();
    assert.equal(status, 200);
    assert.deepEqual([body.succeeded, body.failed, body.errors, body.next], [1, 0, [], null]);
    // The old file of the live org was never recorded as a good backup, so the new one replaces it.
    assert.deepEqual([...state.s3.files.keys()], [buildBackupFilename(state.orgId)]);
    assert.equal((await historyOf(state.orgId)).backup_history.at(-1).verified, true);
  });

  it('restore asks before it replaces data, then replaces it', async () => {
    const restoreRequest = (body) => call(restoreEndpoint, {
      headers: { authorization: `Bearer ${state.token}` },
      body: { org_id: state.orgId, filename: buildBackupFilename(state.orgId), ...body },
    });
    await add(state.orgId, 'client_profiles', { first_name: 'חדש', last_name: RUN_ID });
    const refused = await restoreRequest();
    assert.equal(refused.status, 409);
    assert.equal(refused.body.message, 'restore_target_not_empty');
    assert.ok(refused.body.existing_records >= 2);

    const done = await restoreRequest({ replace_existing: true });
    assert.equal(done.status, 200);
    assert.ok(state.s3.files.has(done.body.previous_data_file));
    assert.equal((await readAllOrgRows(admin, 'client_profiles', state.orgId)).length, 1);

    const missing = await restoreRequest({ filename: `backups/${state.orgId}/2020-02-02.enc` });
    assert.equal(missing.status, 404);
  });
});
