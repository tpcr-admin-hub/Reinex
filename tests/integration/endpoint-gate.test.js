/* eslint-env node */
/**
 * Every endpoint in api/, found by its function.json: a request without a valid session, and one from a
 * user who is not a member of the org, never succeed. A new endpoint is covered the day it is added.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { after, before, it } from 'node:test';

import { todayKey } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, insertRows, rowsOf, seedOrg, seedUser } from './students-fixture.js';

// Open to anyone, on purpose.
const PUBLIC = new Set(['announcement', 'config', 'health', 'health-ready']);
// Anyone may write to these two, and a call sends an e-mail: they have tests of their own.
const SENDS_MAIL = new Set(['contact-request', 'password-reset']);
// About the signed-in user or the product, not about an org.
const NO_ORG = new Set(['me', 'permissions-registry', 'user-context', 'users-me']);
// Opened by the token of an invitation or by a service key instead of a membership.
const OTHER_KEY = new Set(['backup', 'invite-load', 'release-backup', 'storage-cleanup-expired', 'student-required-forms', 'waiting-list-intake']);

// They read the uploaded file before they check who is asking.
const READS_FILE_FIRST = new Set(['documents-check', 'org-documents-check']);

// Enough for a request to pass the checks of its shape and to reach the check of who is asking.
const id = randomUUID();
const today = todayKey();
const FIELDS = {
  id, workspace_id: id, workspaceId: id, entry_id: id, document_id: id, row_ids: [id], candidate_ids: [id], email: 'gate@example.test',
  start_date: today, end_date: today, csv: 'a,b\n1,2', csv_text: 'a,b\n1,2', filename: 'a.csv', status: 'active', role: 'member',
  sourceReference: 'a',
};
const PARAMS = { workspaceId: id };

let org;
let stranger;
// The id in the path of these two is of a row of the org.
const pathOf = {};
const endpoints = [];

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('endpoint-gate');
  stranger = { ...await seedUser('endpoint-gate-stranger'), orgId: org.orgId };
  const [membership] = await rowsOf('org_memberships', org.orgId);
  const [invitation] = await insertRows('org_invitations', [{ org_id: org.orgId, email: 'invited@example.test', invited_by: org.userId, token: randomUUID(), expires_at: '2099-01-01' }]);
  pathOf['org-memberships'] = membership.id;
  pathOf.invitations = invitation.id;
  for (const name of fs.readdirSync('api')) {
    const file = `api/${name}/function.json`;
    if (!fs.existsSync(file) || PUBLIC.has(name) || SENDS_MAIL.has(name)) continue;
    const { methods } = JSON.parse(fs.readFileSync(file, 'utf8')).bindings.find((binding) => binding.type === 'httpTrigger');
    const { default: handler } = await import(`../../api/${name}/index.js`);
    for (const method of methods) {
      if (method.toLowerCase() !== 'options') endpoints.push({ name, handler, method: method.toUpperCase() });
    }
  }
});

/** The endpoints whose answer to `as` is not one of `allowed`, four calls at a time. */
async function unexpected(as, list, allowed) {
  const found = [];
  const queue = [...list];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { name, handler, method } = next;
      const answer = await call(handler, as, method, {
        query: FIELDS,
        params: name in pathOf && !(name === 'invitations' && method !== 'DELETE') ? { restOfPath: pathOf[name] } : PARAMS,
        body: method === 'GET' ? undefined : FIELDS,
      });
      if (!allowed.includes(answer.status)) found.push(`${method} ${name}: ${answer.status} ${answer.body?.message || answer.body?.error || ''}`);
    }
  }));
  return found.sort();
}

it('finds the endpoints', () => assert.ok(endpoints.length > 150, String(endpoints.length)));

it('a request without a valid session is refused as such', async () => {
  const byMembership = endpoints.filter(({ name }) => !OTHER_KEY.has(name) && !READS_FILE_FIRST.has(name));
  assert.deepEqual(await unexpected({ token: 'not-a-token', orgId: org.orgId }, byMembership, [401, 405]), []);
});

it('a user of no org is refused in an org', async () => {
  const inOrg = endpoints.filter(({ name }) => !OTHER_KEY.has(name) && !READS_FILE_FIRST.has(name) && !NO_ORG.has(name));
  assert.deepEqual(await unexpected(stranger, inOrg, [403, 405]), []);
});

it('the other endpoints do not open for a session alone', async () => {
  const otherKey = endpoints.filter(({ name }) => OTHER_KEY.has(name) || READS_FILE_FIRST.has(name));
  assert.deepEqual((await unexpected(stranger, otherKey, [])).filter((line) => / 2\d\d /.test(line)), []);
});
