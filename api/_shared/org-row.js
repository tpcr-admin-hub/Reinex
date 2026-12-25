import { UUID_PATTERN, withOrgScope } from './org-bff.js';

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
