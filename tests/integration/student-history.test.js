/**
 * The student's history tab (GET /api/audit-log?changes_only=true) lists what changed. Who opened
 * the record (logRecordAccess) stays in the full log of the settings page.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/student-history.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, it } from 'node:test';

import auditLogHandler from '../../api/audit-log/index.js';
import { logRecordAccess, logTenantAuditEvent } from '../../api/_shared/tenant-audit.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, seedOrg } from './students-fixture.js';

after(() => cleanupTestOrgs(cleanup));

const studentId = crypto.randomUUID();
let org;

before(async () => {
  org = await seedOrg('student-history');
  const event = { orgId: org.orgId, resourceType: 'student', resourceId: studentId };
  await logTenantAuditEvent(admin, { ...event, actorUserId: org.userId, eventType: 'student.updated' });
  await logRecordAccess(admin, { ...event, userId: org.userId, action: 'viewed' });
});

async function eventTypes(query) {
  const result = await call(auditLogHandler, org, 'GET', { query: { resource_id: studentId, ...query } });
  assert.equal(result.status, 200, explain(result));
  return result.body.logs.map((entry) => entry.action_type).sort();
}

it('the history leaves out who opened the record, and the full log keeps it', async () => {
  assert.deepEqual(await eventTypes({ changes_only: 'true' }), ['student.updated']);
  assert.deepEqual(await eventTypes({}), ['access.student.viewed', 'student.updated']);
});
