/* eslint-env node */
/**
 * Approving imported rows adds to what the farm already has: it never erases a saved detail, and it
 * matches an existing service by its exact name.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import commitHandler from '../../api/import-commit-chunk/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

let org;
let workspaceId;
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('import-commit');
  const [workspace] = await insertRows('import_workspaces', [{ org_id: org.orgId, name: 'ייבוא' }]);
  workspaceId = workspace.id;
});

let key = 0;
async function approve(entityType, candidateData) {
  key += 1;
  const [candidate] = await insertRows('import_candidates', [{
    org_id: org.orgId, workspace_id: workspaceId, import_key: `row-${key}`, entity_type: entityType, status: 'ready', candidate_data: candidateData,
  }]);
  const answer = await call(commitHandler, org, 'POST', { params: { workspaceId }, body: { candidate_ids: [candidate.id] } });
  assert.deepEqual([answer.status, answer.body.failures], [200, []], explain(answer));
}

it('a file without the relationship keeps the one that was saved', async () => {
  const [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'דנה', last_name: 'לוי', identity_number: '10009' }]);
  const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'רות', last_name: 'לוי', phone: '0501111111' }]);
  await insertRows('client_guardians', [{ org_id: org.orgId, client_profile_id: profile.id, guardian_id: guardian.id, relationship: 'mother', is_primary: true }]);
  const row = { identity_number: '10009', guardian_phone: '0501111111' };

  await approve('guardian_link', row);
  const link = async () => (await rowsOf('client_guardians', org.orgId)).map((item) => [item.relationship, item.is_primary]);
  assert.deepEqual(await link(), [['mother', true]]);

  await approve('guardian_link', { ...row, relationship: 'סבתא' });
  assert.deepEqual(await link(), [['mother', true]], 'a word the system does not hold changes nothing');

  await approve('guardian_link', { ...row, relationship: 'מטפלת' });
  assert.deepEqual(await link(), [['caretaker', true]], 'a relationship that is in the file is saved');
});

it('a guardian is linked from a Hebrew file, with or without a relationship', async () => {
  const profiles = await insertRows('client_profiles', ['10010', '10011'].map((number) => ({ org_id: org.orgId, first_name: 'נועם', last_name: 'כהן', identity_number: number })));
  await insertRows('guardians', [{ org_id: org.orgId, first_name: 'אבי', last_name: 'כהן', phone: '0502222222' }]);
  await approve('guardian_link', { identity_number: '10010', guardian_phone: '0502222222', relationship: 'אבא' });
  await approve('guardian_link', { identity_number: '10011', guardian_phone: '0502222222' });
  const links = await Promise.all(profiles.map((profile) => rowsOf('client_guardians', org.orgId, { client_profile_id: profile.id })));
  assert.deepEqual(links.flat().map((item) => [item.relationship, item.is_primary]), [['father', true], ['other', true]]);
});

it('a service is matched by its exact name, not as a pattern', async () => {
  await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה 50 דקות', is_active: true }]);
  await approve('service', { service_name: 'רכיבה 50%' });
  await approve('service', { service_name: 'רכיבה 50%' });
  const names = (await rowsOf('Services', org.orgId)).map((item) => item.name).filter((name) => name.startsWith('רכיבה 50'));
  assert.deepEqual(names.sort(), ['רכיבה 50 דקות', 'רכיבה 50%'].sort());
});
