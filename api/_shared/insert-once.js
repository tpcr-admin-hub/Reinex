// @ts-check
/* eslint-env node */
/**
 * Saving a row once, also when the same request arrives twice (a double click, a retry after a lost
 * response): look for the row, insert it, and when a unique index refuses the insert because another
 * request won, return the row that one saved.
 *
 * The unique index is what stops two requests that arrive together, so every caller needs one. For a
 * key the form sends it is a partial index on (org_id, metadata->>'idempotency_key'):
 * ledger_transactions, finance_corrections and employee_leave_balance_events have it.
 */
import { withOrgScope } from './org-bff.js';

const UNIQUE_VIOLATION = '23505';

/**
 * @param {{ find: () => Promise<any>, insert: () => PromiseLike<{ data: any, error: any }> }} steps
 *   `find` returns the saved row or null, and throws on a failed read.
 * @returns {Promise<{ row: any, duplicate: boolean }>}
 */
export async function insertOnce({ find, insert }) {
  const existing = await find();
  if (existing) return { row: existing, duplicate: true };
  const { data, error } = await insert();
  if (!error) return { row: data, duplicate: false };
  if (error.code !== UNIQUE_VIOLATION) throw error;
  const saved = await find();
  if (!saved) throw error;
  return { row: saved, duplicate: true };
}

/**
 * The metadata a request sent, as a plain object without `idempotency_key`: that key is set only by
 * insertOnceByKey, from the request's own key. Otherwise a row could hold the key of an entry that
 * was not saved yet, and that entry would be answered as already saved.
 */
export function metadataOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const metadata = { ...value };
  delete metadata.idempotency_key;
  return metadata;
}

/** insertOnce by the key the form sent, kept in the row's metadata; without a key it is a plain insert. */
export async function insertOnceByKey(client, orgId, table, payload, { idempotencyKey = null, columns = 'id' } = {}) {
  const insert = (row) => withOrgScope(client, table, orgId).insert(row).select(columns).single();
  if (!idempotencyKey) {
    const { data, error } = await insert(payload.metadata ? { ...payload, metadata: metadataOf(payload.metadata) } : payload);
    if (error) throw error;
    return { row: data, duplicate: false };
  }
  return insertOnce({
    find: async () => {
      const { data, error } = await withOrgScope(client, table, orgId)
        .select(columns)
        .filter('metadata->>idempotency_key', 'eq', idempotencyKey)
        .maybeSingle();
      if (error) throw error;
      return data || null;
    },
    insert: () => insert({ ...payload, metadata: { ...metadataOf(payload.metadata), idempotency_key: idempotencyKey } }),
  });
}
