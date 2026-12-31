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
const ok = ({ data, error }) => { assert.ifError(error); return data; };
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

it('a document is told by its name, and a deleted one by whose it was; nothing of another farm is named', async () => {
  const other = await seedOrg('student-history-other');
  const seedClient = async (orgId, name) => {
    const profile = ok(await admin.from('client_profiles').insert({ org_id: orgId, first_name: name, last_name: 'לוי' }).select('id').single());
    return ok(await admin.from('students').insert({ org_id: orgId, client_profile_id: profile.id }).select('id').single()).id;
  };
  const [mine, foreign] = [await seedClient(org.orgId, 'דנה'), await seedClient(other.orgId, 'זרה')];
  const file = ok(await admin.from('Documents').insert({
    org_id: org.orgId, entity_type: 'student', entity_id: mine, name: 'אישור רפואי', original_name: 'a.pdf', path: 'a.pdf', storage_provider: 'managed',
  }).select('id').single()).id;
  const gone = crypto.randomUUID();
  const event = { orgId: org.orgId, actorUserId: org.userId, resourceType: 'student_file' };
  await logTenantAuditEvent(admin, { ...event, resourceId: file, eventType: 'file.uploaded', details: { entity_type: 'student', entity_id: mine } });
  await logTenantAuditEvent(admin, { ...event, resourceId: gone, eventType: 'file.deleted', details: { entity_type: 'student', entity_id: mine } });
  await logTenantAuditEvent(admin, { ...event, resourceId: gone, eventType: 'file.deleted', details: { entity_type: 'student', entity_id: foreign } });

  const result = await call(auditLogHandler, org, 'GET', { query: {} });
  assert.equal(result.status, 200, explain(result));
  const subjects = result.body.logs.filter((entry) => entry.resource_type === 'student_file').map((entry) => entry.subject_name);
  assert.deepEqual(subjects.sort(), ['אישור רפואי', null, null].sort());
  assert.equal(result.body.names[mine], 'דנה לוי');
  assert.equal(result.body.names[foreign], undefined);
});
