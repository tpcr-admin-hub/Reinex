import { isPlausibleBirthDate } from './birth-date.js';
import { addDays, utcDateKey } from './local-time.js';

const DAY_FIRST = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})$/;
const YEAR_FIRST = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

/** Two digits are a year up to this one ("15" is 2015, "62" is 1962): a birth date is in the past. */
function fullYear(text, today) {
  if (text.length === 4) return Number(text);
  const year = 2000 + Number(text);
  return year > Number(today.slice(0, 4)) ? year - 100 : year;
}

/**
 * A birth date as a spreadsheet holds it: 6.5.2015, 06/05/2015, 6-5-15 (the day first, as in Israel)
 * or 2015-05-06. Returns { value: 'YYYY-MM-DD' or null, valid }; an empty cell is valid.
 */
export function readImportedBirthDate(raw, today = addDays(utcDateKey(), 1)) {
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  if (!text) return { value: null, valid: true };
  const dayFirst = text.match(DAY_FIRST);
  const yearFirst = text.match(YEAR_FIRST);
  let parts = null;
  if (dayFirst) parts = [fullYear(dayFirst[4], today), Number(dayFirst[3]), Number(dayFirst[1])];
  else if (yearFirst) parts = yearFirst.slice(1).map(Number);
  if (!parts) return { value: null, valid: false };
  const [year, month, day] = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  const exists = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  const value = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return exists && isPlausibleBirthDate(value, today) ? { value, valid: true } : { value: null, valid: false };
}
