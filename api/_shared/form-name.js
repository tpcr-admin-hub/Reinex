/* eslint-env node */
import { withOrgScope } from './org-bff.js';

const sameName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Whether another form of the org already has this name; spaces and letter case do not count. */
export async function isFormNameTaken(supabase, orgId, name, { exceptFormId = null } = {}) {
  const { data, error } = await withOrgScope(supabase, 'forms', orgId).select('id, name');
  if (error) throw error;
  return (data || []).some((form) => form.id !== exceptFormId && sameName(form.name) === sameName(name));
}
