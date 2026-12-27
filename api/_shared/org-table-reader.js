/* eslint-env node */
import { withOrgScope } from './org-bff.js';

/** PostgREST answers one request with at most 1000 rows. */
export const TABLE_PAGE_SIZE = 1000;
const READ_ATTEMPTS = 2;

/** The tenant tables whose primary key is not `id`. Checked against the schema by backup-utils.test.js. */
const PRIMARY_KEYS = Object.freeze({ instructor_profiles: 'employee_id' });

export function tablePrimaryKey(table) {
  return PRIMARY_KEYS[table] ?? 'id';
}

async function readOnce(client, table, orgId) {
  const primaryKey = tablePrimaryKey(table);
  const rows = [];
  let expected = null;
  for (;;) {
    let query = withOrgScope(client, table, orgId).select('*', rows.length ? {} : { count: 'exact' });
    if (rows.length) query = query.gt(primaryKey, rows.at(-1)[primaryKey]);
    const { data, count, error } = await query.order(primaryKey, { ascending: true }).limit(TABLE_PAGE_SIZE);
    if (error) throw new Error(`Failed to read ${table}: ${error.message}`);
    if (!Array.isArray(data)) throw new Error(`Failed to read ${table}: no rows and no error were returned`);
    if (expected === null) {
      if (!Number.isInteger(count)) throw new Error(`Failed to read ${table}: the row count is missing`);
      expected = count;
    }
    for (const row of data) rows.push(row);
    // A server limit under 1000 also gives short pages, so a short page ends the read only at the count.
    if (data.length === 0 || (data.length < TABLE_PAGE_SIZE && rows.length >= expected)) {
      return { rows, expected };
    }
  }
}

/**
 * Every row an org has in one table, in primary key order. Each page starts after the last key read, so
 * a row added or removed during the read cannot shift the pages. Throws on any error, and when fewer
 * rows came back than the table's own count (after one more try: a row may be deleted meanwhile).
 */
export async function readAllOrgRows(client, table, orgId) {
  let result;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    result = await readOnce(client, table, orgId);
    if (result.rows.length >= result.expected) return result.rows;
  }
  throw new Error(`Failed to read ${table}: ${result.rows.length} of ${result.expected} rows were returned`);
}
