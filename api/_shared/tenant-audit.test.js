import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { changedFieldNames, logRecordAccess, logTenantAuditEvent, OUTSIDER_REFUSALS_PER_HOUR } from './tenant-audit.js';

/**
 * A client whose inserts are recorded; audit_log inserts fail when failAudit is set. `member` answers
 * the membership read, `earlier` counts the refusals already saved, `readError` fails both reads.
 */
function fakeClient({ failAudit = false, member = true, earlier = 0, readError = null } = {}) {
  const inserts = [];
  return {
    inserts,
    from(table) {
      return {
        select() {
          const answer = { data: member ? [{ id: 'm-1' }] : [], count: earlier, error: readError };
          const chain = { then: (resolve) => resolve(answer) };
          for (const filter of ['eq', 'is', 'like', 'gte', 'limit']) chain[filter] = () => chain;
          return chain;
        },
        insert(row) {
          inserts.push({ table, row });
          const result = failAudit && table === 'audit_log'
            ? { data: null, error: { message: 'connection reset' } }
            : { data: { id: 'row-1', correlation_id: 'c-1' }, error: null };
          const chain = { select: () => chain, maybeSingle: async () => result, then: (resolve) => resolve(result) };
          return chain;
        },
        delete() {
          const chain = { lt: async () => ({ error: null }) };
          return chain;
        },
      };
    },
  };
}

const ORG = '7c0e7a52-3b1d-4f0e-9c55-2f8a4d6b1e90';

describe('logRecordAccess', () => {
  it('records who opened which record, by type and id only', async () => {
    const client = fakeClient();
    await logRecordAccess(client, { orgId: 'org-1', userId: 'user-1', resourceType: 'student', resourceId: 'stu-1', action: 'viewed' });
    assert.equal(client.inserts.length, 1);
    const { table, row } = client.inserts[0];
    assert.equal(table, 'audit_log');
    assert.equal(row.event_type, 'access.student.viewed');
    assert.equal(row.resource_type, 'student');
    assert.equal(row.resource_id, 'stu-1');
    assert.equal(row.actor_user_id, 'user-1');
    assert.equal(row.org_id, 'org-1');
    assert.equal(row.details, null);
  });

  it('records a refused attempt with its reason, and leaves out an id that is not a uuid', async () => {
    const client = fakeClient();
    const refused = { orgId: ORG, userId: 'user-1', resourceType: 'document', action: 'downloaded', refusedReason: 'not_member' };
    await logRecordAccess(client, { ...refused, resourceId: '3f6b1d1e-8f1c-4b62-9f0a-5a4c1b2d3e4f' });
    await logRecordAccess(client, { ...refused, resourceId: 'typed by the caller' });
    const rows = client.inserts.map((entry) => entry.row);
    assert.deepEqual(rows.map((row) => row.event_type), ['access.document.downloaded.refused', 'access.document.downloaded.refused']);
    assert.deepEqual(rows.map((row) => row.resource_id), ['3f6b1d1e-8f1c-4b62-9f0a-5a4c1b2d3e4f', null]);
    assert.deepEqual(rows[0].details, { reason: 'not_member' });
    assert.deepEqual(rows.map((row) => [row.org_id, row.metadata]), [[ORG, null], [ORG, null]]);
  });

  it('keeps a refused attempt of a user with no membership out of the log of the org they asked for', async () => {
    const refused = { orgId: ORG, userId: 'user-1', resourceType: 'document', action: 'downloaded', refusedReason: 'not_member' };
    const client = fakeClient({ member: false, earlier: OUTSIDER_REFUSALS_PER_HOUR - 1 });
    await logRecordAccess(client, refused);
    await logRecordAccess(client, { ...refused, orgId: 'typed by the caller' });
    assert.deepEqual(client.inserts.map(({ row }) => [row.org_id, row.metadata]), [[null, { requested_org_id: ORG }], [null, null]]);

    const full = fakeClient({ member: false, earlier: OUTSIDER_REFUSALS_PER_HOUR });
    await logRecordAccess(full, refused);
    assert.deepEqual(full.inserts, [], 'the hourly limit is reached');

    const memberOverLimit = fakeClient({ earlier: 100 });
    await logRecordAccess(memberOverLimit, refused);
    assert.equal(memberOverLimit.inserts.length, 1, 'the limit is not for a member');

    const failing = fakeClient({ readError: { message: 'connection reset' } });
    await logRecordAccess(failing, refused);
    assert.deepEqual(failing.inserts.map(({ table, row }) => [table, row.org_id ?? null]), [['error_events', null]]);
  });

  it('refuses an action outside viewed, downloaded, exported', async () => {
    await assert.rejects(
      logRecordAccess(fakeClient(), { orgId: 'org-1', userId: 'user-1', resourceType: 'student', action: 'edited' }),
      /viewed, downloaded, exported/,
    );
  });
});

describe('a failed audit_log write', () => {
  it('is saved to error_events with the event type, and the caller goes on', async () => {
    const client = fakeClient({ failAudit: true });
    const result = await logTenantAuditEvent(client, {
      orgId: 'org-1', actorUserId: 'user-1', eventType: 'access.document.downloaded', resourceType: 'document', resourceId: 'doc-1',
    });
    assert.equal(result, null);
    const tracked = client.inserts.find((entry) => entry.table === 'error_events');
    assert.ok(tracked, 'the failure is tracked');
    assert.equal(tracked.row.public_message, 'audit_log_write_failed');
    assert.equal(tracked.row.org_id, 'org-1');
    assert.equal(tracked.row.actor_user_id, 'user-1');
    assert.deepEqual(tracked.row.metadata, { event_type: 'access.document.downloaded' });
  });
});

it('changedFieldNames lists the fields that differ, without their values', () => {
  const before = { phone: '1', email: null, metadata: { a: [1] }, updated_at: 'x' };
  assert.deepEqual(changedFieldNames(before, { phone: '2', metadata: { a: [1] }, updated_at: 'y' }), ['phone']);
  assert.deepEqual(changedFieldNames(null, { phone: '2', email: null }), ['phone']);
});
