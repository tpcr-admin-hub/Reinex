/* eslint-env node */
import { withOrgScope } from './org-bff.js';

const sameName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Whether another row of the org's table ("forms", "Services") already has this name; spaces and letter
 * case do not count. A row that keeps the name it has is never refused.
 */
export async function isNameTaken(supabase, orgId, table, name, { exceptId = null, activeOnly = false } = {}) {
  const { data, error } = await withOrgScope(supabase, table, orgId).select('id, name, is_active');
  if (error) throw error;
  const wanted = sameName(name);
  const namesakes = data.filter((row) => sameName(row.name) === wanted);
  if (namesakes.some((row) => row.id === exceptId)) return false;
  return namesakes.some((row) => !activeOnly || row.is_active);
}
