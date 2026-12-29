// The same rule as the server's (coerceNationalId in api/_shared/student-validation.js).
const IDENTITY_NUMBER_PATTERN = /^\d{5,12}$/;

export const INVALID_IDENTITY_NUMBER = 'תעודת הזהות אינה תקינה. יש להזין 5 עד 12 ספרות.';

export function isIdentityNumber(value) {
  return IDENTITY_NUMBER_PATTERN.test(String(value ?? '').trim());
}
