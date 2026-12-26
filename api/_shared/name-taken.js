/* eslint-env node */
import { withOrgScope } from './org-bff.js';

const sameName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Whether another row of the org's table ("forms", "Services") already has this name; spaces and letter
 * case do not count. A row that keeps the name it has is never refused. With `activeOnly` a disabled row
 * holds no name, so enabling it again is a new use of its name: pass no name to check the one it has.
 */
export async function isNameTaken(supabase, orgId, table, name, { exceptId = null, activeOnly = false } = {}) {
  const { data, error } = await withOrgScope(supabase, table, orgId).select('id, name, is_active');
  if (error) throw error;
  const current = data.find((row) => row.id === exceptId);
  const wanted = sameName(name ?? current?.name);
  const namesakes = data.filter((row) => sameName(row.name) === wanted);
  const holdsAName = (row) => !activeOnly || row.is_active;
  if (namesakes.includes(current) && holdsAName(current)) return false;
  return namesakes.some((row) => row !== current && holdsAName(row));
}
