/* eslint-env node */
/**
 * The nightly deletion of clients whose retention period ended. The period is decided in Postgres
 * (public.client_delete_after, database/setup-sql.js); nobody approves each client, and a legal
 * hold keeps a client until it is released (docs/product/privacy-retention-options.md, PRIV-1).
 *
 * For each client the files in managed storage are deleted first and the rows after them, in one
 * transaction that checks the period again. When a file cannot be deleted the rows stay and the next
 * night repeats the client; deleting a file twice is harmless. A file in the farm's own storage
 * (BYOS) belongs to the farm and stays there, as in an org purge.
 */
import { withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

export const RETENTION_BATCH = 200;
export const RETENTION_BUDGET_MS = 20000;

async function managedFilesOf(supabase, orgId, clientProfileId) {
  const { data: entityIds, error: idsError } = await supabase.rpc('client_document_owners', {
    p_org_id: orgId, p_client_profile_id: clientProfileId,
  });
  if (idsError) throw idsError;
  const { data, error } = await selectInChunks(
    () => withOrgScope(supabase, 'Documents', orgId).select('id, path, storage_provider'),
    'entity_id',
    entityIds ?? [],
  );
  if (error) throw error;
  // A document without a provider counts as managed, as in an org purge.
  return data.filter((document) => document.storage_provider !== 'byos' && document.path).map((document) => document.path);
}

/** Read again before each client's files: the list is older than a hold set during the run, and a deleted file is gone. */
async function isHeld(supabase, orgId, clientProfileId) {
  const { data, error } = await withOrgScope(supabase, 'client_profiles', orgId)
    .select('legal_hold_at').eq('id', clientProfileId).maybeSingle();
  if (error) throw error;
  return Boolean(data?.legal_hold_at);
}

/** Returns { deleted, remaining, errors: [{ orgId, clientProfileId, stage, message }] }. */
export async function deleteExpiredClients(supabase, storageDriver, { budgetMs = RETENTION_BUDGET_MS, now = Date.now } = {}) {
  const startedAt = now();
  const { data: due, error } = await supabase.rpc('clients_past_retention', { p_limit: RETENTION_BATCH });
  if (error) throw error;

  const result = { deleted: 0, remaining: 0, errors: [] };
  for (const [index, { org_id: orgId, client_profile_id: clientProfileId }] of due.entries()) {
    if (index > 0 && now() - startedAt >= budgetMs) {
      result.remaining = due.length - index;
      break;
    }
    let stage = 'files';
    try {
      if (await isHeld(supabase, orgId, clientProfileId)) continue;
      for (const path of await managedFilesOf(supabase, orgId, clientProfileId)) await storageDriver.delete(path);
      stage = 'rows';
      const { data, error: deleteError } = await supabase.rpc('delete_expired_client', {
        p_org_id: orgId, p_client_profile_id: clientProfileId,
      });
      if (deleteError) throw deleteError;
      if (data?.deleted) result.deleted += 1;
    } catch (clientError) {
      result.errors.push({ orgId, clientProfileId, stage: `client_retention_${stage}`, message: clientError?.message || 'client_retention_failed' });
    }
  }
  return result;
}
