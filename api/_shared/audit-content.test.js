/* eslint-env node */
// What the audit helpers store: ids, codes, amounts and field names stay, a personal value is dropped.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { auditErrorCode, withoutPersonalValues } from './audit-content.js';
import { logAuditEvent, logSystemAuditEvent } from './audit-log.js';
import { logTenantAuditEvent } from './tenant-audit.js';

test('ids, statuses, dates, amounts, flags and field names are kept as they are', () => {
  const details = {
    client_profile_id: '3f6b1d1e-8f1c-4b62-9f0a-050123456789',
    updated_fields: ['phone', 'identity_number', 'notes'],
    guardian_change: { before: { id: 'g-1', relationship: 'mother' }, after: null },
    status: 'active',
    submitted_at: '2026-12-25T08:00:00.000Z',
    at: new Date(0),
    amount: 123456789,
    notes: true,
    email: null,
    filename: 'backup-20261225-0500000000.json.gz',
    original_org_name: 'חווה',
  };
  assert.deepEqual(withoutPersonalValues(details), details);
  assert.equal(withoutPersonalValues(null), null);
});

test('a personal value is dropped at any depth and its field is named', () => {
  assert.deepEqual(
    withoutPersonalValues({
      employee_id: 'e-1',
      invited_email: 'a@example.test',
      changes: [{ field: 'x', first_name: 'א' }],
      before: { notes: 'טקסט', answers: { q1: 'כן' } },
    }),
    {
      employee_id: 'e-1',
      changes: [{ field: 'x' }],
      before: {},
      removed_fields: ['answers', 'first_name', 'invited_email', 'notes'],
    },
  );
});

test('an email, a phone or an identity number is dropped under any name', () => {
  for (const value of ['write to a@example.test', '050-0000011', '+972500000011', 'call 0500000011 now', '000000018']) {
    assert.deepEqual(withoutPersonalValues({ previous: value }), { previous: null, removed_fields: ['previous'] }, value);
  }
});

test('a support justification is kept as it was written', () => {
  assert.deepEqual(withoutPersonalValues({ reason: 'request of a@example.test' }), { reason: 'request of a@example.test' });
});

test('an error leaves its code, not its message', () => {
  assert.equal(auditErrorCode({ code: '23505', message: 'Key (email)=(a@example.test) already exists' }), '23505');
  assert.equal(auditErrorCode(new TypeError('x')), 'TypeError');
  assert.equal(auditErrorCode(null), 'unknown_error');
});

test('all three writers store the cleaned details and no states', async () => {
  const rows = [];
  const answer = { data: { id: 'a1' }, error: null };
  const client = { from: () => ({ insert: (row) => { rows.push(row); return { select: () => ({ single: async () => answer, maybeSingle: async () => answer }) }; } }) };
  const entry = { orgId: 'o', resourceType: 'student', resourceId: 's', details: { phone: '0500000011' } };
  await logAuditEvent(client, { ...entry, userId: 'u', userEmail: 'actor@example.test', userRole: 'admin', actionType: 'x', actionCategory: 'y' });
  await logSystemAuditEvent(client, { ...entry, actionType: 'x', actionCategory: 'y' });
  await logTenantAuditEvent(client, { ...entry, eventType: 'x', beforeState: { phone: '1' }, afterState: { phone: '2' } });
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.deepEqual(row.details, { removed_fields: ['phone'] });
    assert.ok(!('before_state' in row) && !('after_state' in row));
  }
});
