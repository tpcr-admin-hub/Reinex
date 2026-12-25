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
    phone: PHONE, email: EMAIL, date_of_birth: '2015-03-04', metadata: { origin: NOTE },
  }]);
  seedClient.count += 1;
  const [student] = await insertRows('students', [{
    org_id: org.orgId, client_profile_id: profile.id, notes_internal: NOTE, medical_provider: 'קופה', metadata: { level: 3 },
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
  for (const field of ['identity_number', 'phone', 'email', 'date_of_birth', 'metadata']) {
    assert.deepEqual(details.client.values[field], profile[field], field);
  }
  for (const field of ['notes_internal', 'medical_provider', 'metadata']) assert.deepEqual(details.student.values[field], student[field], field);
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
      row('students', before.student, ['notes_internal', 'medical_provider', 'metadata']),
      row('client_profiles', before.profile, ['identity_number', 'phone', 'email', 'date_of_birth', 'metadata']),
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
