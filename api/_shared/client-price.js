// @ts-check
/* eslint-env node */
/**
 * The customer's own lesson price by date ("מחיר אישי", stage 7, owner decision 4). It is the key
 * 'price' in `client_settings_history`: a version per client profile and effective date, holding
 * `{ amount }` in agorot, or `{ amount: null }` for "no personal price from this date". A lesson uses the version in
 * force on its local date; with none, the service price on that date applies (service-prices.js).
 * The personal price applies only to a private lesson (no HMO authorization, or after its quota).
 *
 * Student rows keep the field the screens read, `special_rate`, as the price today, plus the next
 * scheduled change (`special_rate_next`, `special_rate_next_on`; a next value of null means the
 * personal price ends on that date).
 *
 * Write: only the RPCs `create_student` (in force since the beginning, 2000-01-01) and
 * `update_student` (from a date, only when it differs from the price in force on it). The price typed
 * for one lesson is not a personal price: it is on the participant (`agreed_price_agorot`).
 */
import { isDateKey, isRecordDateKey, normalizeDateKey, todayKey } from './local-time.js';
import { normalizeString, withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';
import { coerceAgorot } from './currency.js';

export const CLIENT_PRICE_KEY = 'price';

const PRICE_COLUMNS = 'client_profile_id, setting_key, effective_date, settings_value, notes, created_at';

function amountOf(settingsValue) {
  const value = settingsValue && typeof settingsValue === 'object' ? settingsValue.amount : settingsValue;
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? coerceAgorot(number) : null;
}

/** The price versions of the given client profiles. */
export async function loadClientPriceRows(client, orgId, clientProfileIds) {
  const ids = Array.from(new Set((clientProfileIds || []).map((id) => normalizeString(id)).filter(Boolean)));
  if (!normalizeString(orgId) || ids.length === 0) return [];
  const { data, error } = await selectInChunks(
    () => withOrgScope(client, 'client_settings_history', orgId)
      .select(PRICE_COLUMNS)
      .eq('setting_key', CLIENT_PRICE_KEY),
    'client_profile_id',
    ids,
  );
  if (error) throw error;
  return data || [];
}

/** One client's versions, newest first: { effective_date, amount (agorot or null), notes }. */
export function listClientPriceVersions(rows, clientProfileId) {
  const id = normalizeString(clientProfileId);
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => normalizeString(row?.client_profile_id) === id
      && normalizeString(row?.setting_key) === CLIENT_PRICE_KEY
      && isDateKey(normalizeDateKey(row?.effective_date)))
    .map((row) => ({
      effective_date: normalizeDateKey(row.effective_date),
      amount: amountOf(row.settings_value),
      notes: row.notes ?? null,
      created_at: row.created_at ?? null,
    }))
    .sort((left, right) => right.effective_date.localeCompare(left.effective_date));
}

/** The customer's own price on `dateKey` in agorot, or null when there is none on that date. */
export function clientPriceOnDate(rows, clientProfileId, dateKey) {
  const date = normalizeDateKey(dateKey);
  if (!isDateKey(date)) return null;
  return listClientPriceVersions(rows, clientProfileId).find((version) => version.effective_date <= date)?.amount ?? null;
}

/** The price fields of a student row: today's personal price and the next scheduled change. */
export function clientPriceFields(rows, clientProfileId, today = todayKey()) {
  const versions = listClientPriceVersions(rows, clientProfileId);
  const current = versions.find((version) => version.effective_date <= today) || null;
  const next = versions.filter((version) => version.effective_date > today).pop() || null;
  return {
    special_rate: current ? current.amount : null,
    special_rate_next: next ? next.amount : null,
    special_rate_next_on: next ? next.effective_date : null,
  };
}

/**
 * Rows that carry a client profile id (`profileKey`, default `client_profile_id`) with the price
 * fields as of today, read with one query.
 */
export async function withClientPriceToday(client, orgId, rows, { profileKey = 'client_profile_id', today = todayKey() } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = list.map((row) => row?.[profileKey]).filter(Boolean);
  if (ids.length === 0) return list;
  const priceRows = await loadClientPriceRows(client, orgId, ids);
  return list.map((row) => (row?.[profileKey] ? { ...row, ...clientPriceFields(priceRows, row[profileKey], today) } : row));
}

/** Checks a personal price version. `amount` is agorot or null (no personal price). */
export function validateClientPriceVersion({ amount, effectiveDate }) {
  const date = normalizeDateKey(effectiveDate);
  if (!isRecordDateKey(date)) return { error: 'invalid_special_rate_effective_date' };
  if (amount === null || amount === undefined || amount === '') return { value: { amount: null, effectiveDate: date } };
  const number = Number(amount);
  if (!Number.isInteger(number) || number < 0) return { error: 'invalid_special_rate' };
  return { value: { amount: number, effectiveDate: date } };
}
