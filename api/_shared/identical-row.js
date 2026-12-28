/* eslint-env node */
import { isDeepStrictEqual } from 'node:util';
import { withOrgScope } from './org-bff.js';

/**
 * The saved row that holds exactly these values, or null. A form that is sent again after its answer
 * was lost asks for the same thing twice; the create endpoint then answers with the row it already saved.
 * Two requests in the same instant can still both save: money, lessons and students have a unique index.
 *
 * @param {Record<string, any>} values a column and its value; null means the column is empty
 */
export async function findIdenticalRow(client, orgId, table, values, columns = '*') {
  let query = withOrgScope(client, table, orgId).select(columns);
  for (const [column, value] of Object.entries(values)) {
    if (value === null) query = query.is(column, null);
    else if (typeof value !== 'object') query = query.eq(column, value);
  }
  const { data, error } = await query.order('id').limit(50);
  if (error) throw error;
  const lists = Object.entries(values).filter(([, value]) => value !== null && typeof value === 'object');
  return data.find((row) => lists.every(([column, value]) => isDeepStrictEqual(row[column], value))) || null;
}
