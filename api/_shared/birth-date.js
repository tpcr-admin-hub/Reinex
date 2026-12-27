/**
 * Birth dates ("YYYY-MM-DD"), for the API and the browser (src/lib/birth-date.js re-exports it).
 * A child's date also decides how long the record is kept: docs/product/privacy-retention-options.md.
 */
export const EARLIEST_BIRTH_DATE = '1900-01-01';

/** True when the date is not in the future and not before 1900. `today` is the local day. */
export function isPlausibleBirthDate(birthDate, today) {
  return birthDate >= EARLIEST_BIRTH_DATE && birthDate <= today;
}

/** The age in whole years on `today`, or null when there is no date or it is later than `today`. */
export function ageOn(birthDate, today) {
  if (!birthDate || birthDate > today) return null;
  const years = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return today.slice(5) < birthDate.slice(5) ? years - 1 : years;
}
