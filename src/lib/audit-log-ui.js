import { formatCurrency } from './currency.js';
import { formatInstant } from './local-time.js';
import {
  ACTION_LABELS_HE, CATEGORY_LABELS_HE, DETAIL_LABELS_HE, FEATURE_LABELS_HE, FIELD_LABELS_HE, RESOURCE_LABELS_HE, ROLE_LABELS_HE,
  SETTING_LABELS_HE, TECHNICAL_DETAILS, TECHNICAL_FIELDS, VALUE_LABELS_BY_KEY,
} from './audit-labels.js';

/** Agorot in the entry; shown in shekels. */
const MONEY_KEY = /(^|_)amount(_|$)|^rate_(before|after)$|^instructor_earning_/;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeActionToken(actionType) {
  return String(actionType || '').trim();
}

function humanizeToken(value) {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  return normalized
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDateLikeString(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return formatInstant(trimmed, { day: 'numeric', month: 'numeric', year: 'numeric' });
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return formatInstant(trimmed);

  return '';
}

function shortId(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length <= 18) return raw;
  return `${raw.slice(0, 8)}...${raw.slice(-6)}`;
}

function tryParseStructuredString(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  // Convert pseudo-json fragments like: next::{...},previous::{...}
  const pseudoJson = trimmed.replace(/([A-Za-z_][\w]*)::/g, '"$1":');
  if (pseudoJson !== trimmed) {
    const wrapped = pseudoJson.trim().startsWith('{') ? pseudoJson : `{${pseudoJson}}`;
    try {
      return JSON.parse(wrapped);
    } catch {
      return null;
    }
  }

  return null;
}

/** Keys whose values are named by the map of another key. */
const VALUE_MAP_OF_KEY = {
  old_role: 'permission', new_role: 'permission', removed_role: 'permission',
  previous_status: 'status', next_status: 'status', participant_status: 'status', lesson_status: 'status', workflow_status: 'status',
  from: 'status', to: 'status', pay_basis_before: 'pay_basis', previous: 'storage_access', value: 'storage_access',
};
const NAMED_KEYS = { key: SETTING_LABELS_HE, keys: SETTING_LABELS_HE, permission_key: FEATURE_LABELS_HE };

function translateEnumValue(rawValue, key) {
  const normalizedKey = String(key || '').trim().toLowerCase();
  const normalizedValue = String(rawValue || '').trim().toLowerCase();
  if (!normalizedValue) return '';
  const names = NAMED_KEYS[normalizedKey] || VALUE_LABELS_BY_KEY[VALUE_MAP_OF_KEY[normalizedKey] || normalizedKey];
  if (names?.[normalizedValue]) return names[normalizedValue];
  // The code of a failure (a database or mail error) is for the support team.
  return normalizedKey === 'reason' && /^([A-Za-z]+Error|Error|\d{5}|[a-z0-9]+(_[a-z0-9]+)+)$/.test(String(rawValue).trim())
    ? `תקלה טכנית (${String(rawValue).trim()})` : '';
}

const isIdKey = (key) => /(^|_)ids?$/.test(String(key || ''));
const FIELD_LISTS = new Set(['updated_fields', 'changed_fields']);
/** Lists of records of which only the number is told. */
const COUNTED_LISTS = new Set(['updated_students', 'unmoved', 'not_joined']);
const COUNT_GROUPS = new Set(['summary', 'future_lessons']);

function formatValueInternal(value, key, depth, seen, resolvers) {
  if (value === null || typeof value === 'undefined') {
    return '—';
  }

  if (typeof value === 'boolean') {
    return value ? 'כן' : 'לא';
  }

  if (typeof value === 'number') {
    return MONEY_KEY.test(String(key || '')) ? formatCurrency(value) : String(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '—';

    const translatedEnum = translateEnumValue(trimmed, key);
    if (translatedEnum) return translatedEnum;

    const parsedFromString = tryParseStructuredString(trimmed);
    if (parsedFromString && depth < 3) {
      return formatValueInternal(parsedFromString, key, depth + 1, seen, resolvers);
    }

    const dateLike = formatDateLikeString(trimmed);
    if (dateLike) return dateLike;

    if (isIdKey(key) && UUID_PATTERN.test(trimmed)) {
      return resolvers?.names?.[trimmed] || shortId(trimmed);
    }

    return trimmed;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return '—';

    if (FIELD_LISTS.has(key)) {
      return [...new Set(value.filter((item) => !TECHNICAL_FIELDS.has(item)).map((item) => getAuditFieldLabel(item)))].join(', ');
    }
    if (COUNTED_LISTS.has(key)) return String(value.length);
    if (isIdKey(key)) {
      const known = value.map((id) => resolvers?.names?.[id]).filter(Boolean);
      return [...known, ...(known.length < value.length ? [known.length ? `ועוד ${value.length - known.length}` : String(value.length)] : [])].join(', ');
    }

    if (value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
      return value.map((item) => formatValueInternal(item, key, depth + 1, seen, resolvers)).join(', ');
    }

    if (depth >= 2) {
      return `${value.length} פריטים`;
    }

    return value
      .map((item, idx) => `${idx + 1}) ${formatValueInternal(item, key, depth + 1, seen, resolvers)}`)
      .join(' ; ');
  }

  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '...';
    }
    seen.add(value);

    const entries = Object.entries(value).filter(([childKey, childValue]) => {
      if (childValue === null || typeof childValue === 'undefined') return false;
      if (TECHNICAL_DETAILS.has(childKey) && childKey !== 'action') return false;
      if (COUNT_GROUPS.has(key) && (childValue === 0 || childValue?.length === 0)) return false;
      // An id without a name says nothing to the reader.
      if (isIdKey(childKey) && typeof childValue === 'string') return Boolean(resolvers?.names?.[childValue.trim()]);
      return true;
    });
    if (entries.length === 0) {
      return '—';
    }

    if (depth >= 2) {
      return entries
        .slice(0, 4)
        .map(([childKey, childValue]) => `${getAuditDetailLabel(childKey)}: ${formatValueInternal(childValue, childKey, depth + 1, seen, resolvers)}`)
        .join(' | ');
    }

    return entries
      .map(([childKey, childValue]) => `${getAuditDetailLabel(childKey)}: ${formatValueInternal(childValue, childKey, depth + 1, seen, resolvers)}`)
      .join(' | ');
  }

  return String(value);
}

/** "ההרשאה: משרד (לפני כן: הדרכה)" for a change of role, and whether the person gives lessons; else ''. */
export function describeRoleChange(details) {
  const parts = [];
  if (details?.new_role) parts.push(`ההרשאה: ${translateEnumValue(details.new_role, 'permission')} (לפני כן: ${translateEnumValue(details.old_role, 'permission')})`);
  if (typeof details?.teaches === 'boolean') parts.push(`העברת שיעורים: ${details.teaches ? 'כן' : 'לא'}`);
  return parts.join(' · ');
}

export function getAuditActionLabel(actionType) {
  const raw = normalizeActionToken(actionType);
  if (!raw) return 'פעולה';

  const lower = raw.toLowerCase();
  const underscoreToDot = lower.replace(/_/g, '.');

  return (
    ACTION_LABELS_HE[raw] ||
    ACTION_LABELS_HE[raw.toUpperCase()] ||
    ACTION_LABELS_HE[lower] ||
    ACTION_LABELS_HE[underscoreToDot] ||
    humanizeToken(raw)
  );
}

export function getAuditCategoryLabel(category) {
  const raw = String(category || '').trim().toLowerCase();
  return CATEGORY_LABELS_HE[raw] || humanizeToken(raw) || '';
}

export function getAuditDetailLabel(key) {
  const raw = String(key || '').trim();
  if (!raw) return '';
  return DETAIL_LABELS_HE[raw] || FIELD_LABELS_HE[raw] || SETTING_LABELS_HE[raw] || humanizeToken(raw);
}

export function getAuditFieldLabel(name) {
  return FIELD_LABELS_HE[name] || getAuditDetailLabel(name);
}

export function getAuditResourceLabel(resourceType) {
  const raw = String(resourceType || '').trim().toLowerCase();
  return RESOURCE_LABELS_HE[raw] || humanizeToken(raw);
}

export function getAuditRoleLabel(role) {
  const raw = String(role || '').trim().toLowerCase();
  return ROLE_LABELS_HE[raw] || humanizeToken(raw);
}

const isEmpty = (value) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
const sameDetail = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/** The details of an entry that holds before and after: only what changed, and what it was. */
function describeChange({ before, after, updates }, names) {
  const changed = Object.keys(after).filter((key) => !TECHNICAL_FIELDS.has(key) && !sameDetail(before[key], after[key]));
  const rows = changed.map((key) => ({
    key,
    label: getAuditFieldLabel(key),
    value: `${formatAuditDetailValue(after[key], key, { names })} (לפני כן: ${formatAuditDetailValue(before[key], key, { names })})`,
  }));
  for (const [key, value] of Object.entries(updates || {})) {
    if (key in after || TECHNICAL_FIELDS.has(key) || isEmpty(value)) continue;
    rows.push({ key, label: getAuditFieldLabel(key), value: formatAuditDetailValue(value, key, { names }) });
  }
  return rows;
}

const DETAIL_ORDER = Object.keys(DETAIL_LABELS_HE);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * What an entry tells the reader beyond its title: [{ key, label, value }]. Technical details, empty
 * values and ids without a name are left out. `names` is what api/audit-log returns: id to name.
 */
export function describeAuditDetails(details, { names = {}, subjectName = '' } = {}) {
  if (!isObject(details)) return [];
  const hasChange = isObject(details.before) && isObject(details.after);
  const rows = hasChange ? describeChange(details, names) : [];
  // The database keeps the keys in its own order; the order of the names is the reader's (from before to).
  const ordered = Object.entries(details).sort(([left], [right]) => DETAIL_ORDER.indexOf(left) - DETAIL_ORDER.indexOf(right));
  for (const [key, value] of ordered) {
    if (TECHNICAL_DETAILS.has(key) || isEmpty(value) || (hasChange && ['before', 'after', 'updates'].includes(key))) continue;
    // The student is the client: one name is enough.
    if ((key === 'client_profile_id' && names[details.student_id]) || (key === 'client_profile_ids' && !isEmpty(details.student_ids))) continue;
    if (typeof value === 'string' && isIdKey(key) && (!names[value] || names[value] === subjectName)) continue;
    const text = formatAuditDetailValue(value, key, { names });
    if (text && text !== '—') rows.push({ key, label: getAuditDetailLabel(key), value: text });
  }
  return rows;
}

export function getAuditActionVariant(actionType) {
  const normalized = normalizeActionToken(actionType).toLowerCase().replace(/_/g, '.');
  if (!normalized) return 'outline';

  if (/(delete|cancel|revoke|disconnect|disable|remove)/.test(normalized)) {
    return 'destructive';
  }

  if (/(create|invite|upload|configure|reactivate|enable)/.test(normalized)) {
    return 'secondary';
  }

  return 'default';
}

export function formatAuditDetailValue(value, key = '', resolvers = {}) {
  return formatValueInternal(value, key, 0, new WeakSet(), resolvers);
}
