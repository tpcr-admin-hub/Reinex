/* eslint-env node */
/**
 * One Hebrew file from its rows to saved clients: analysis, a correction in the review, approval.
 * The farm already has a client whose identity number was saved without its first zero, and two
 * clients who share an e-mail; the workspace holds more rows than one database answer returns.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import candidatesHandler from '../../api/import-candidates/index.js';
import commitHandler from '../../api/import-commit-chunk/index.js';
import analyzeHandler from '../../api/import-workspaces-analyze-chunk/index.js';
import checkIdHandler from '../../api/students-check-id/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

const SOURCE = 'תלמידים';
const FILE = [
  { שם: 'דנה', משפחה: 'לוי', 'ת.ז': '010009', טלפון: '0501111111', 'תאריך לידה': '6.5.2015', הורה: 'רות', 'טלפון הורה': '0502222222', קרבה: 'אמא' },
  { שם: 'נועם', משפחה: 'כהן', 'ת.ז': '10010', טלפון: '0503333333', 'תאריך לידה': '', הורה: 'אבי', 'טלפון הורה': '0504444444', קרבה: 'סבא' },
  { שם: 'מאיה', משפחה: 'כהן', 'ת.ז': '10011', טלפון: '', 'תאריך לידה': '1.2.16', הורה: 'אבי', 'טלפון הורה': '0504444444', קרבה: '' },
];

let org;
let workspaceId;
let existing;
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('import-flow');
  const map = (columns) => ({ enabled: true, field_map: Object.fromEntries(Object.entries(columns).map(([field, column]) => [field, { source_reference: SOURCE, column }])) });
  const [workspace] = await insertRows('import_workspaces', [{
    org_id: org.orgId,
    name: 'ייבוא',
    config: { mappings: { entities: {
      customer: { ...map({ first_name: 'שם', last_name: 'משפחה', identity_number: 'ת.ז', phone: 'טלפון', date_of_birth: 'תאריך לידה' }), fixed_values: { customer_type: 'student' } },
      guardian: { ...map({ guardian_first_name: 'הורה', guardian_last_name: 'משפחה', guardian_phone: 'טלפון הורה' }) },
      guardian_link: { ...map({ identity_number: 'ת.ז', guardian_phone: 'טלפון הורה', relationship: 'קרבה' }) },
    } } },
  }]);
  workspaceId = workspace.id;
  await insertRows('import_rows', FILE.map((raw, index) => ({ org_id: org.orgId, workspace_id: workspaceId, source_reference: SOURCE, row_index: index, raw_data: raw })));
  // The last of these rows, past the first 1,000, repeats an identity number of the file.
  const older = Array.from({ length: 1100 }, (_, index) => ({
    org_id: org.orgId, workspace_id: workspaceId, import_key: `older-${index}`, entity_type: 'customer', status: 'ready', candidate_data: { first_name: 'קודם', last_name: String(index), identity_number: String(20000 + index) },
  }));
  for (let from = 0; from < older.length; from += 500) await insertRows('import_candidates', older.slice(from, from + 500));
  [existing] = await insertRows('client_profiles', [
    { org_id: org.orgId, first_name: 'דנה', last_name: 'לוי', identity_number: '10009' },
    { org_id: org.orgId, first_name: 'א', last_name: 'שותף', identity_number: '10012', email: 'family@test.local' },
    { org_id: org.orgId, first_name: 'ב', last_name: 'שותף', identity_number: '10013', email: 'family@test.local' },
  ]);
});

async function candidatesOf(type) {
  const { data, error } = await admin.from('import_candidates').select('*').eq('org_id', org.orgId).eq('entity_type', type).not('source_row_id', 'is', null);
  assert.ifError(error);
  return data;
}
const codes = (candidate) => candidate.issues.filter((item) => item.severity === 'blocker').map((item) => item.code);
const change = (candidate, body) => call(candidatesHandler, org, 'PATCH', { params: { candidateId: candidate.id }, body: { workspace_id: workspaceId, ...body } });

it('the analysis finds the client the farm has, also when a zero is missing, and reads the dates', async () => {
  const answer = await call(analyzeHandler, org, 'POST', { params: { workspaceId }, body: { source_reference: SOURCE, row_index_from: 0, row_index_to: 2 } });
  assert.equal(answer.status, 200, explain(answer));
  const customers = await candidatesOf('customer');
  const byName = (name) => customers.find((row) => row.candidate_data.first_name === name);
  assert.deepEqual(codes(byName('דנה')), ['duplicate_identity_number']);
  assert.equal(byName('דנה').issues.find((item) => item.code === 'duplicate_identity_number').existing_client_profile_id, existing.id);
  assert.deepEqual([codes(byName('נועם')), codes(byName('מאיה'))], [[], []]);
  assert.deepEqual([byName('דנה').candidate_data.date_of_birth, byName('מאיה').candidate_data.date_of_birth], ['2015-05-06', '2016-02-01']);

  const links = await candidatesOf('guardian_link');
  assert.deepEqual(links.map((row) => row.candidate_data.relationship).sort(), [null, 'mother', 'סבא'].sort());
  assert.match(links.find((row) => row.candidate_data.relationship === 'סבא').issues.find((item) => item.field === 'relationship').message, /סבא/);
});

it('the identity check of a new client finds it too', async () => {
  const answer = await call(checkIdHandler, org, 'GET', { query: { identity_number: '000010009' } });
  assert.equal(answer.status, 200, explain(answer));
  assert.equal(answer.body.exists, true);
});

it('a row is corrected with an e-mail two clients share, and with a number found past the first 1,000 rows', async () => {
  const noam = (await candidatesOf('customer')).find((row) => row.candidate_data.first_name === 'נועם');
  const shared = await change(noam, { candidate_data_patch: { email: 'family@test.local' } });
  assert.equal(shared.status, 200, explain(shared));

  const last = (await rowsOf('import_candidates', org.orgId, { entity_type: 'customer' }, 'id')).length;
  assert.equal(last, 1000, 'one answer of the database holds 1,000 rows');
  for (const number of ['20000', '20550', '21099']) {
    const repeated = await change(noam, { candidate_data_patch: { identity_number: number } });
    assert.equal(repeated.status, 200, explain(repeated));
    const row = (await rowsOf('import_candidates', org.orgId, { id: noam.id }))[0];
    assert.deepEqual(codes(row), ['duplicate_identity_in_file'], number);
  }
  assert.equal((await change(noam, { candidate_data_patch: { identity_number: '10010' } })).status, 200);
});

it('the approved rows become clients with their guardians, and the known client is not made twice', async () => {
  const dana = (await candidatesOf('customer')).find((row) => row.candidate_data.first_name === 'דנה');
  const linked = await change(dana, { decisions_patch: { action: 'link_to_existing', linked_id: existing.id }, status: 'ready' });
  assert.equal(linked.status, 200, explain(linked));
  const ids = [];
  for (const type of ['customer', 'guardian', 'guardian_link']) ids.push(...(await candidatesOf(type)).map((row) => row.id));
  const answer = await call(commitHandler, org, 'POST', { params: { workspaceId }, body: { candidate_ids: ids } });
  assert.deepEqual([answer.status, answer.body.failures], [200, []], explain(answer));

  const profiles = await rowsOf('client_profiles', org.orgId);
  assert.equal(profiles.length, 5);
  const links = await rowsOf('client_guardians', org.orgId);
  const nameOf = new Map(profiles.map((row) => [row.id, row.first_name]));
  assert.deepEqual(links.map((row) => [nameOf.get(row.client_profile_id), row.relationship]).sort(), [['דנה', 'mother'], ['מאיה', 'other'], ['נועם', 'other']]);
  assert.equal((await rowsOf('guardians', org.orgId)).length, 2, 'the parent of two children is one guardian');
});
