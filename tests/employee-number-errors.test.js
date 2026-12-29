import assert from 'node:assert/strict';
import { it } from 'node:test';
import { employeeNumberProblems, employeeNumberRefusal } from '../src/components/settings/employee-management/employee-number-errors.js';

const refusal = (status, data) => Object.assign(new Error('x'), { status, data });

it('an identity number that is not 5 to 12 digits is stopped before saving; empty is allowed', () => {
  for (const identityNumber of ['', '  ', null, '10004', ' 10004 ']) assert.deepEqual(employeeNumberProblems({ identityNumber }), {});
  for (const identityNumber of ['2', 'אבג', '100-04']) assert.match(employeeNumberProblems({ identityNumber }).identityNumber, /5 עד 12 ספרות/);
});

it('a refusal of one of the two numbers goes to its field, and any other error stays a message', () => {
  assert.match(employeeNumberRefusal(refusal(400, { message: 'invalid_identity_number' })).identityNumber, /5 עד 12 ספרות/);
  const taken = 'מספר העובד כבר רשום בכרטיס של דנה לוי.';
  assert.deepEqual(employeeNumberRefusal(refusal(409, { message: taken, message_kind: 'user', code: 'duplicate_employee_id' })), { employeeId: taken });
  assert.equal(employeeNumberRefusal(refusal(500, { message: 'failed_to_save_instructor' })), null);
});
