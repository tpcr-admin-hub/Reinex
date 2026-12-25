import { isPlausibleBirthDate } from '../../../lib/birth-date.js';
import { todayKey } from '../../../lib/local-time.js';

/**
 * What is wrong with the birth date of a student form, or ''. A new student needs a date, or the
 * explicit "not known": a required field alone makes people type an invented date, and the date
 * decides how long the record is kept.
 */
export function birthDateError(value, { unknown = false, required = false } = {}) {
  if (value) return isPlausibleBirthDate(value, todayKey()) ? '' : 'תאריך הלידה אינו תקין.';
  return required && !unknown ? 'יש להזין תאריך לידה, או לסמן שאינו ידוע.' : '';
}
