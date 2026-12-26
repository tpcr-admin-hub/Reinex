/* eslint-env node */
/**
 * The import screen reads the candidates 50 at a time. Rows of one import are saved together, so they
 * share a creation time: every page together must still hold each row once, a full last page must not
 * end in an error, and a page past the end (its rows were just approved) is empty with the real total.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import candidatesHandler from '../../api/import-candidates/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, seedOrg } from './students-fixture.js';

let org;
let workspaceId;
let ids;
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('import-paging');
  const [workspace] = await insertRows('import_workspaces', [{ org_id: org.orgId, name: 'ייבוא' }]);
  workspaceId = workspace.id;
  const rows = await insertRows('import_candidates', Array.from({ length: 150 }, (_, index) => ({
    org_id: org.orgId, workspace_id: workspaceId, import_key: `row-${index}`, entity_type: 'customer', status: 'needs_review', candidate_data: { first_name: `תלמיד ${index}` },
  })));
  ids = rows.map((row) => row.id);
});

const page = (number, query = {}) => call(candidatesHandler, org, 'GET', { query: { workspace_id: workspaceId, page: String(number), ...query } });

it('the pages hold every row once, also after some rows were changed', async () => {
  // A changed row moves in the table: without a full order the pages would repeat it and miss another.
  const { error } = await admin.from('import_candidates').update({ blocking_issues_count: 1 }).in('id', ids.filter((_, index) => index % 7 === 0));
  assert.ifError(error);
  const seen = [];
  for (let number = 1; number <= 3; number += 1) {
    const answer = await page(number);
    assert.equal(answer.status, 200, explain(answer));
    seen.push(...answer.body.candidates.map((row) => row.id));
    const touched = await admin.from('import_candidates').update({ blocking_issues_count: number }).eq('id', ids[number * 3]);
    assert.ifError(touched.error);
  }
  assert.deepEqual([...seen].sort(), [...ids].sort());
});

it('the page after a full last page is empty, and says how many rows there are', async () => {
  for (const number of [4, 9]) {
    const answer = await page(number);
    assert.equal(answer.status, 200, `page ${number}: ${explain(answer)}`);
    assert.deepEqual([answer.body.candidates, answer.body.total], [[], 150]);
  }
  const none = await page(1, { status: 'failed' });
  assert.deepEqual([none.status, none.body.candidates, none.body.total], [200, [], 0]);
});
