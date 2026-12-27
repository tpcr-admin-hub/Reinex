/* eslint-env node */
/**
 * Shared student validation and coercion utilities
 * Used by /api/students and /api/students-maintenance-import
 * 
 * Note: These functions return {value, valid, provided?} objects for consistency
 * with the maintenance import CSV processing flow.
 */
import { isPlausibleBirthDate } from './birth-date.js';
import { addDays, utcDateKey } from './local-time.js';

const ISRAELI_PHONE_PATTERN = /^(?:0(?:5[0-9]|[2-4|8-9][0-9])-?\d{7}|(?:\+?972-?)?5[0-9]-?\d{7})$/;
const NATIONAL_ID_PATTERN = /^\d{5,12}$/;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateIsraeliPhone(value) {
  if (value === null || value === undefined) {
    return { value: null, valid: true };
  }
  
  if (typeof value !== 'string') {
    return { value: null, valid: false };
  }
  
  let trimmed = value.trim();
  if (!trimmed) {
    return { value: null, valid: true };
  }
  
  // Handle Excel text formula format: ="0546341150"
  // Strip the formula wrapper before validation AND storage
  if (trimmed.startsWith('="') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(2, -1);
  }
  
  const normalized = trimmed.replace(/[\s-]/g, '');
  
  // Auto-add leading 0 if missing (Excel often strips it)
  // Israeli phone numbers are 9-10 digits
  // Mobile: 05X-XXXXXXX (10 digits, starts with 05)
  // Landline: 0[2-4,8-9]-XXXXXXX (9-10 digits, starts with 02/03/04/08/09)
  // If we get 9 digits without leading 0, prepend it
  let finalValue = trimmed;
  if (/^[2-5|8-9]\d{7,8}$/.test(normalized)) {
    finalValue = '0' + trimmed;
  }
  
  // Re-normalize after potential 0 addition
  const finalNormalized = finalValue.replace(/[\s-]/g, '');
  if (ISRAELI_PHONE_PATTERN.test(finalNormalized)) {
    // Return the corrected value (with leading 0, without Excel formula)
    return { value: finalValue, valid: true };
  }
  
  return { value: null, valid: false };
}

export function coerceNationalId(raw) {
  if (raw === null || raw === undefined) {
    return { value: null, valid: true, provided: false };
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { value: null, valid: true, provided: false };
    }
    if (NATIONAL_ID_PATTERN.test(trimmed)) {
      return { value: trimmed, valid: true, provided: true };
    }
  }

  return { value: null, valid: false, provided: true };
}

export function coerceIdentityNumber(raw) {
  // Identity number semantics are identical to legacy national_id for now.
  return coerceNationalId(raw);
}

/**
 * The ways one identity number may be saved: with the zeros it starts with, or without some of them
 * (a person or a spreadsheet leaves them out). A lookup by identity number looks for all of them.
 */
export function identitySpellings(identityNumber) {
  const digits = identityNumber.replace(/^0+/, '');
  const spellings = new Set([identityNumber]);
  for (let length = Math.max(digits.length, 5); length <= 9; length += 1) spellings.add(digits.padStart(length, '0'));
  return [...spellings];
}

export function coerceEmail(raw) {
  if (raw === null || raw === undefined) {
    return { value: null, valid: true };
  }

  if (typeof raw !== 'string') {
    return { value: null, valid: false };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: null, valid: true };
  }

  if (EMAIL_PATTERN.test(trimmed)) {
    return { value: trimmed, valid: true };
  }

  return { value: null, valid: false };
}

export function coerceOptionalText(value) {
  if (value === null || value === undefined) {
    return { value: null, valid: true };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return { value: trimmed || null, valid: true };
  }
  return { value: null, valid: false };
}

/** What whoever gives the lesson must know: short, because it is read at a glance (src/features/clients/utils/safety-note.js). */
const SAFETY_NOTE_MAX_LENGTH = 200;

export function coerceSafetyNote(value) {
  const result = coerceOptionalText(value);
  return result.valid && (result.value?.length ?? 0) > SAFETY_NOTE_MAX_LENGTH ? { value: null, valid: false } : result;
}

export function coerceBooleanFlag(raw, { defaultValue = null, allowUndefined = true } = {}) {
  if (raw === undefined) {
    return { value: defaultValue, valid: allowUndefined, provided: false };
  }

  if (raw === null) {
    return { value: defaultValue, valid: false, provided: true };
  }

  if (typeof raw === 'boolean') {
    return { value: raw, valid: true, provided: true };
  }

  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) {
      return { value: defaultValue, valid: false, provided: true };
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y' || normalized === 'on' || normalized === 'כן') {
      return { value: true, valid: true, provided: true };
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'n' || normalized === 'off' || normalized === 'לא') {
      return { value: false, valid: true, provided: true };
    }
    return { value: defaultValue, valid: false, provided: true };
  }

  if (typeof raw === 'number') {
    if (raw === 1) {
      return { value: true, valid: true, provided: true };
    }
    if (raw === 0) {
      return { value: false, valid: true, provided: true };
    }
  }

  return { value: defaultValue, valid: false, provided: true };
}

export function coerceTags(value) {
  if (value === null || value === undefined) {
    return { value: null, valid: true };
  }

  if (Array.isArray(value)) {
    const normalized = value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean);
    return { value: normalized.length ? normalized : null, valid: true };
  }

  if (typeof value === 'string') {
    const normalized = value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    return { value: normalized.length ? normalized : null, valid: true };
  }

  return { value: null, valid: false };
}

/**
 * Coerce an optional birth date (YYYY-MM-DD): a real date, not in the future and not before 1900.
 * A day ahead of UTC is allowed, for a birth that is entered on its local day.
 * @param {*} raw 
 * @returns {{ value: string | null, valid: boolean }}
 */
export function coerceBirthDate(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { value: null, valid: true };
  }
  if (typeof raw !== 'string') {
    return { value: null, valid: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: null, valid: true };
  }
  // Basic date format validation (YYYY-MM-DD)
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!datePattern.test(trimmed)) {
    return { value: null, valid: false };
  }
  // Parse components explicitly. The Date constructor normalizes impossible
  // values (for example 2026-02-31), which must not pass validation.
  const [year, month, day] = trimmed.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return { value: null, valid: false };
  }
  const tomorrow = addDays(utcDateKey(), 1);
  if (!isPlausibleBirthDate(trimmed, tomorrow)) {
    return { value: null, valid: false };
  }
  return { value: trimmed, valid: true };
}

/**
 * Coerce notification method (whatsapp or email)
 * @param {*} raw 
 * @returns {{ value: string, valid: boolean }}
 */
export function coerceNotificationMethod(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { value: 'whatsapp', valid: true }; // Default
  }
  if (typeof raw !== 'string') {
    return { value: 'whatsapp', valid: false };
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'whatsapp' || trimmed === 'email') {
    return { value: trimmed, valid: true };
  }
  return { value: 'whatsapp', valid: false };
}

/**
 * Coerce optional numeric field (for special_rate, etc.)
 * @param {*} raw 
 * @returns {{ value: number | null, valid: boolean }}
 */
export function coerceOptionalNumeric(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { value: null, valid: true };
  }
  const num = parseFloat(raw);
  if (isNaN(num)) {
    return { value: null, valid: false };
  }
  return { value: num, valid: true };
}

/**
 * Coerce optional JSONB field
 * @param {*} raw 
 * @returns {{ value: any | null, valid: boolean }}
 */
export function coerceOptionalJsonb(raw) {
  if (raw === null || raw === undefined) {
    return { value: null, valid: true };
  }
  // If it's already an object, return it
  if (typeof raw === 'object') {
    return { value: raw, valid: true };
  }
  // If it's a string, try to parse it
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { value: null, valid: true };
    }
    try {
      const parsed = JSON.parse(trimmed);
      return { value: parsed, valid: true };
    } catch {
      return { value: null, valid: false };
    }
  }
  return { value: null, valid: false };
}

/**
 * Coerce onboarding status enum
 * @param {*} raw 
 * @returns {{ value: string, valid: boolean }}
 */
export function coerceOnboardingStatus(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { value: 'not_started', valid: true }; // Default
  }
  if (typeof raw !== 'string') {
    return { value: 'not_started', valid: false };
  }
  const trimmed = raw.trim().toLowerCase();
  const legacyAliasMap = {
    in_progress: 'pending_forms',
    completed: 'approved',
  };
  const normalized = legacyAliasMap[trimmed] || trimmed;
  const validStatuses = ['not_started', 'pending_forms', 'approved'];
  if (validStatuses.includes(normalized)) {
    return { value: normalized, valid: true };
  }
  return { value: 'not_started', valid: false };
}

/**
 * Coerce optional email (alias for coerceEmail for consistency)
 * @param {*} raw 
 * @returns {{ value: string | null, valid: boolean }}
 */
export function coerceOptionalEmail(raw) {
  return coerceEmail(raw);
}

/**
 * Coerce optional string (consistent interface)
 * @param {*} raw 
 * @returns {{ value: string | null, valid: boolean }}
 */
export function coerceOptionalString(raw) {
  return coerceOptionalText(raw);
}
