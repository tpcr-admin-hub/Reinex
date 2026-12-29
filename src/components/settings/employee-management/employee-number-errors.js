import { publicErrorCode, resolveUserErrorMessage } from '../../../lib/error-support.js';
import { INVALID_IDENTITY_NUMBER, isIdentityNumber } from '../../../lib/identity-number.js';

const FIELD_OF_CODE = {
  invalid_identity_number: 'identityNumber',
  duplicate_employee_identity: 'identityNumber',
  duplicate_employee_id: 'employeeId',
};

/** Before saving: what is wrong with the typed identity number, by field. Empty is allowed. */
export function employeeNumberProblems({ identityNumber }) {
  return !String(identityNumber ?? '').trim() || isIdentityNumber(identityNumber) ? {} : { identityNumber: INVALID_IDENTITY_NUMBER };
}

/** The server's refusal of one of the two numbers, by field, to show next to it; null for any other error. */
export function employeeNumberRefusal(error) {
  const field = FIELD_OF_CODE[publicErrorCode(error)];
  return field ? { [field]: resolveUserErrorMessage(error, 'המספר לא נשמר.') } : null;
}
