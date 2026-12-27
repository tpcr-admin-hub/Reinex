import { UUID_PATTERN, withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

/**
 * Whether the org has a row with this id. Every id that comes in a request body and is saved as a
 * reference is checked here first. Throws when the database cannot answer.
 */
export async function rowExistsInOrg(client, table, orgId, id) {
  if (!UUID_PATTERN.test(String(id || ''))) return false;
  const { data, error } = await withOrgScope(client, table, orgId).select('id').eq('id', id).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/** Whether the employee works now: nothing new is given to one who was disabled. Throws like rowExistsInOrg. */
export async function employeeIsActive(client, orgId, employeeId) {
  const { data, error } = await withOrgScope(client, 'Employees', orgId).select('id').eq('id', employeeId).eq('is_active', true).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

/** The same check for a list of ids: true when every one of them is a row of the org. */
export async function rowsExistInOrg(client, table, orgId, ids) {
  const wanted = new Set(ids.map((id) => String(id || '').toLowerCase()));
  if (wanted.size === 0) return true;
  if ([...wanted].some((id) => !UUID_PATTERN.test(id))) return false;
  const { data, error } = await selectInChunks(() => withOrgScope(client, table, orgId).select('id'), 'id', [...wanted]);
  if (error) throw error;
  return data.length === wanted.size;
}
