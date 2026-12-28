import test from 'node:test';
import assert from 'node:assert/strict';
import { AUDIT_ACTIONS } from '../../api/_shared/audit-log.js';
import { describeRoleChange, getAuditActionLabel, getAuditDetailLabel } from './audit-log-ui.js';

const ENGLISH = /[a-z]{3,}/i;

test('every action that is recorded has a Hebrew name', () => {
  const unnamed = Object.values(AUDIT_ACTIONS).filter((action) => ENGLISH.test(getAuditActionLabel(action)));
  assert.deepEqual(unnamed, []);
});

test('a change of role is told in words, and only the parts that changed', () => {
  assert.equal(describeRoleChange({ old_role: 'member', new_role: 'office' }), 'ההרשאה: משרד (לפני כן: הדרכה)');
  assert.equal(describeRoleChange({ updated_fields: ['teaches'], teaches: false }), 'העברת שיעורים: לא');
  assert.equal(describeRoleChange({ updated_fields: ['phone'] }), '');
});

test('every field of an employee card has a Hebrew name', () => {
  const fields = ['first_name', 'middle_name', 'last_name', 'employee_id', 'employee_type', 'phone', 'email', 'start_date', 'end_date',
    'is_active', 'notes', 'working_days', 'annual_leave_days', 'employment_scope', 'metadata', 'instructor_types', 'instructor_profile', 'service_capabilities'];
  assert.deepEqual(fields.filter((field) => ENGLISH.test(getAuditDetailLabel(field))), []);
});
