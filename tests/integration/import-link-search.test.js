/* eslint-env node */
/**
 * The search that links an imported row to an existing client: it finds a client by a parent too, shows
 * the first ten by name, and never answers "no match" when a part of the search failed. The office
 * would then add the same client a second time.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import search from '../../api/import-link-search/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, seedOrg, startProxy } from './students-fixture.js';

const LETTERS = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט', 'י', 'כ', 'ל'];
let org;
// The endpoint keeps one database client, so every call goes through the proxy and `failing` is the switch.
let proxy;
let failing = false;
after(async () => {
  await proxy?.close();
  await cleanupTestOrgs(cleanup);
});
before(async () => {
  proxy = await startProxy((method, path) => failing && path.includes('/client_guardians'));
  org = await seedOrg('link-search');
  const rows = (names) => names.map((first_name) => ({ org_id: org.orgId, first_name, last_name: 'כהן' }));
  await insertRows('client_profiles', rows([...LETTERS].reverse()));
  const [child] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'נועם', last_name: 'לוי' }]);
  const [parent] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'רונית', last_name: 'ברק' }]);
  await insertRows('client_guardians', [{ org_id: org.orgId, client_profile_id: child.id, guardian_id: parent.id, relationship: 'mother' }]);
});

const find = (query) => call(search, org, 'GET', { query: { query }, supabaseUrl: proxy.url });

it('finds a client by the name of a parent, and shows the first ten matches by name', async () => {
  const byParent = await find('רונית');
  assert.deepEqual(byParent.body.results.map((row) => [row.first_name, row.guardians.map((guardian) => guardian.first_name)]), [['נועם', ['רונית']]], explain(byParent));
  const many = await find('כהן');
  assert.deepEqual(many.body.results.map((row) => row.first_name), LETTERS.slice(0, 10), explain(many));
});

it('a search that failed in the middle is an error, not "no match"', async () => {
  failing = true;
  const answer = await find('רונית');
  assert.deepEqual([answer.status, answer.body.message], [500, 'failed_to_search_profiles'], explain(answer));
});
