/* eslint-env node */
/**
 * What an audit entry may hold: ids, statuses, dates, amounts, counts, codes and the names of the
 * changed fields, never a personal value. The audit log cannot be edited and outlives the record it
 * describes, so a value written there stays after the client's details were sealed. The values
 * before and after a change are in history_log.
 *
 * The three writers (logAuditEvent, logSystemAuditEvent, logTenantAuditEvent) pass every entry
 * through withoutPersonalValues; tests/audit-writers.test.js checks the callers' source.
 */

/** Names of an organization, not of a person. */
const ORGANIZATION_NAME_KEYS = new Set(['org_name', 'original_org_name', 'tombstone_name']);

/**
 * Kept as written: the justification a system admin must give for a support action, and what a user
 * writes when closing their own account (the screen says it is saved in the audit log).
 */
const JUSTIFICATION_KEYS = new Set(['reason', 'legal_basis', 'reason_text']);

const PERSONAL_KEY = new RegExp([
  '^(.*_)?(name|names|phone|phones|email|emails|address|identity_number|birth_date|date_of_birth)$',
  '^(.*_)?(note|notes|comment|comments|text|message|description|diagnosis)$',
  '^(.*_)?(answers|content_schema|form_schema|token)$',
  '^.*_override_reason$',
].join('|'), 'i');

const EMAIL = /[^\s@"]+@[^\s@"]+\.[^\s@"]+/;
const PHONE = /(?<![\w-])(?:\+?972[- ]?|0)\d(?:[- ]?\d){7,8}(?![\w-])/;
const IDENTITY_NUMBER = /^\d{9}$/;

export function isPersonalKey(key) {
  return PERSONAL_KEY.test(key) && !ORGANIZATION_NAME_KEYS.has(key) && !JUSTIFICATION_KEYS.has(key);
}

function isPersonalText(text) {
  const trimmed = text.trim();
  return EMAIL.test(trimmed) || PHONE.test(trimmed) || IDENTITY_NUMBER.test(trimmed);
}

/** A flag, a count or an empty value under a personal key says nothing about the person. */
function holdsContent(value) {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value) && typeof value === 'object';
}

function clean(value, removed, name = 'value') {
  if (typeof value === 'string') {
    if (!isPersonalText(value)) return value;
    removed.add(name);
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => clean(item, removed, name));
  }
  // A Date and the like are saved as their JSON form.
  if (!value || typeof value !== 'object' || typeof value.toJSON === 'function') return value;
  const kept = {};
  for (const [key, item] of Object.entries(value)) {
    if (isPersonalKey(key) && holdsContent(item)) removed.add(key);
    else if (JUSTIFICATION_KEYS.has(key) && typeof item === 'string') kept[key] = item;
    else kept[key] = clean(item, removed, key);
  }
  return kept;
}

/**
 * The entry's details without personal values. A value that was dropped leaves its field name in
 * removed_fields, so the entry still says what it was about and the action never fails because of it.
 */
export function withoutPersonalValues(details) {
  if (!details || typeof details !== 'object') return null;
  const removed = new Set();
  const kept = clean(details, removed);
  return removed.size ? { ...kept, removed_fields: [...removed].sort() } : kept;
}

/** The code of an error for an audit entry; its message can quote a value (a duplicate email, a row). */
export function auditErrorCode(error) {
  return String(error?.code || error?.name || 'unknown_error');
}
