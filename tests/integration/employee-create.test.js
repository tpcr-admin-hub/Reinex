/* eslint-env node */
/**
 * A new employee is saved with their services and break time, or not at all: a card left behind by a
 * failed save would refuse the next attempt with "this number is taken".
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, it } from 'node:test';

import instructors from '../../api/instructors/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg, startProxy } from './students-fixture.js';

let proxy;
after(async () => {
  await proxy?.close();
  await cleanupTestOrgs(cleanup);
});

it('an employee whose services or break time could not be saved is not left behind', async () => {
  const org = await seedOrg('employee-create');
  const [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה', duration_minutes: 45 }]);
  let failingTable = '';
  proxy = await startProxy((method, path) => method === 'POST' && failingTable && path.includes(`/${failingTable}`));
  const create = () => call(instructors, org, 'POST', {
    supabaseUrl: proxy.url,
    body: {
      first_name: 'מדריך', last_name: 'חדש', employee_id: 'E-1', employee_type: 'instructor', break_time_minutes: 10,
      service_capabilities: [{ service_id: service.id, max_students: 3 }],
    },
  });
  for (failingTable of ['instructor_profiles', 'instructor_service_capabilities']) {
    const failed = await create();
    assert.equal(failed.status, 500, `${failingTable}: ${explain(failed)}`);
    assert.deepEqual(await rowsOf('Employees', org.orgId), [], failingTable);
  }
  failingTable = '';
  const saved = await create();
  assert.equal(saved.status, 200, explain(saved));
  const capabilities = await rowsOf('instructor_service_capabilities', org.orgId);
  assert.deepEqual(capabilities.map((row) => [row.employee_id, row.max_students]), [[saved.body.id, 3]]);
});
