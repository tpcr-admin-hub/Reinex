import { withOrgScope } from './org-bff.js';
import { ensureOrgPermissions } from './permissions-utils.js';

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * The stored metadata of session_form_config with the ready answers that came in the request (each list
 * without repeats and up to the org's cap; ignored when the org has no ready answers). Returns
 * `{ error }` when what is stored cannot be read: saving then would erase it.
 */
export async function mergeSessionFormMetadata(client, orgId, entries) {
  const target = entries.find((entry) => entry.key === 'session_form_config' && Object.prototype.hasOwnProperty.call(entry, 'metadata'));
  if (!target) return { error: null };

  const permissions = await ensureOrgPermissions(client, orgId);
  if (!permissions) return { error: new Error('org_permissions_unavailable') };
  const { data: existing, error } = await withOrgScope(client, 'Settings', orgId)
    .select('metadata')
    .eq('key', 'session_form_config')
    .maybeSingle();
  if (error) return { error };

  const merged = isPlainObject(existing?.metadata) ? { ...existing.metadata } : {};
  if (String(permissions.session_form_preanswers_enabled) === 'true') {
    const cap = Number.parseInt(String(permissions.session_form_preanswers_cap ?? '50'), 10);
    const effectiveCap = Number.isFinite(cap) && cap > 0 ? cap : 50;
    const incoming = isPlainObject(target.metadata?.preconfigured_answers) ? target.metadata.preconfigured_answers : {};
    merged.preconfigured_answers = Object.fromEntries(Object.entries(incoming)
      .filter(([questionId, list]) => questionId && Array.isArray(list))
      .map(([questionId, list]) => [
        questionId,
        [...new Set(list.filter((text) => typeof text === 'string').map((text) => text.trim()).filter(Boolean))].slice(0, effectiveCap),
      ]));
  }
  target.metadata = merged;
  return { error: null };
}
