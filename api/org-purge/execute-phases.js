/**
 * Execute Phases (M4).
 *
 * Runs the 14-phase manifest deletion sequence for a single org.
 * Phases are executed SEQUENTIALLY — each phase must complete before the next begins,
 * because later phases depend on earlier ones having removed FK-referenced rows.
 *
 * Before any phase, the org's files in managed storage (R2) are deleted (storage-handler.js). If that
 * fails, no row is deleted and the result says `aborted` (owner decision 2026-12-16: no orphaned
 * files); the purge can run again once storage works.
 * Phase 14.4 ("organizations") issues the tombstone UPDATE — it is never hard-deleted.
 *
 * "Rollback" semantics:
 *   Azure Functions + Supabase JS does NOT support distributed ACID transactions across
 *   all manifest tables. Instead, the manifest is ordered so that each delete is idempotent:
 *   re-running execute on a partially-purged org finds 0 rows in the tables already done. Rows are
 *   deleted in batches, and the run stops at the deadline or at the first table that fails; the org
 *   gets its tombstone only when every table is empty, so an org with rows left never looks purged.
 *   Recovery from a failure is: fix the blocker, prepare and execute again.
 *   A true single-transaction rollback is out of scope for v1 (see README Section 1).
 *
 * Returns:
 *   { aborted, finished, deletedCounts, tombstonedOrg, phaseErrors, storage }
 *
 * See README Section 3 for the full manifest and phase descriptions.
 */

import { DELETABLE_ENTRIES, TOMBSTONE_ENTRY } from './purge-manifest.js';
import { deleteOrgManagedFiles } from './storage-handler.js';

// One batch must stay far below the statement timeout, also where each row writes history.
const BATCH_SIZE = 1000;

/**
 * @typedef {Object} ExecutePhasesResult
 * @property {boolean} aborted                        - True when the storage cleanup failed and nothing was deleted.
 * @property {boolean} finished                       - True when every table is empty and the tombstone is written.
 * @property {Record<string, number>} deletedCounts   - Rows this run deleted per table.
 * @property {TombstonedOrg|null} tombstonedOrg       - Tombstone result for the org row (null when not finished).
 * @property {PhaseError[]}  phaseErrors              - The failure that stopped the run, or empty.
 * @property {import('./storage-handler.js').StorageResult} storage - Storage cleanup result.
 *
 * @typedef {Object} TombstonedOrg
 * @property {string} id
 * @property {string} originalName
 * @property {string} tombstoneName
 * @property {string} tombstoneSlug
 *
 * @typedef {Object} PhaseError
 * @property {string} table
 * @property {string} step
 * @property {string} message
 */

/**
 * Execute all purge phases in order.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} client  Service-role client.
 * @param {string} orgId     UUID of the org to purge.
 * @param {string} orgName   Live org name captured at prepare time (used for tombstone).
 * @param {Record<string, string>} env  Azure Function environment (for storage bucket name and R2).
 * @param {{ deleteManagedFiles?: typeof deleteOrgManagedFiles, deadline?: number }} [options]
 *   deadline: the time (ms) after which no new batch starts; the caller runs it again to continue.
 * @returns {Promise<ExecutePhasesResult>}
 */
export async function executePhases(client, orgId, orgName, env, {
  deleteManagedFiles = deleteOrgManagedFiles,
  deadline = Infinity,
} = {}) {
  const deletedCounts = {};
  const phaseErrors = [];

  // ── Storage first: a failure stops the purge before any row is deleted ────
  const storage = await deleteManagedFiles(client, orgId, env);
  if (storage.error) {
    return { aborted: true, finished: false, deletedCounts, tombstonedOrg: null, phaseErrors, storage };
  }

  // ── Phase 1–13 + 14.1–14.3: hard_delete entries ───────────────────────────
  const stopped = () => ({ aborted: false, finished: false, deletedCounts, tombstonedOrg: null, phaseErrors, storage });
  for (const entry of DELETABLE_ENTRIES) {
    deletedCounts[entry.table] = 0;
    for (;;) {
      if (Date.now() >= deadline) return stopped();
      const { data: count, error } = await client.rpc('purge_org_rows', {
        p_table: entry.table, p_org_column: entry.orgIdColumn, p_org_id: orgId, p_limit: BATCH_SIZE,
      });
      if (error) {
        phaseErrors.push({ table: entry.table, step: entry.step, message: error.message });
        return stopped();
      }
      deletedCounts[entry.table] += count;
      if (count < BATCH_SIZE) break;
    }
  }

  // ── Phase 14.4: tombstone the organizations row ────────────────────────────
  const tombstonedOrg = await applyTombstone(client, orgId, orgName, phaseErrors);

  return { aborted: false, finished: phaseErrors.length === 0, deletedCounts, tombstonedOrg, phaseErrors, storage };
}

/**
 * The organizations columns the tombstone keeps (README Section 14.5). Every other column of the
 * table must be written by the tombstone; execute-phases.test.js fails when a new column is neither.
 */
export const TOMBSTONE_PRESERVED_COLUMNS = Object.freeze(['id', 'created_by', 'created_at']);

/**
 * Applies the tombstone UPDATE to the organizations row.
 * Wipes all sensitive columns; preserves id, created_by, created_at.
 * See README Section 14.5 for the exact column contract.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} client
 * @param {string} orgId
 * @param {string} originalName
 * @param {PhaseError[]} phaseErrors  - Mutated in place on error.
 * @returns {Promise<TombstonedOrg>}
 */
async function applyTombstone(client, orgId, originalName, phaseErrors) {
  const tombstoneName = `PURGED: ${originalName}`;
  const tombstoneSlug = `purged-${orgId}`;

  const now = new Date().toISOString();
  const { error } = await client
    .from(TOMBSTONE_ENTRY.pgName)
    .update({
      name:                  tombstoneName,
      slug:                  tombstoneSlug,
      purged_at:             now,
      verified_at:           null,
      permissions:           {},
      logo_url:              null,
      storage_profile:       {},
      storage_grace_ends_at: null,
      backup_history:        [],
      policy_links:          null,
      legal_settings:        null,
      metadata:              null,
      updated_at:            now,
    })
    .eq('id', orgId);

  if (error) {
    phaseErrors.push({
      table: TOMBSTONE_ENTRY.table,
      step: TOMBSTONE_ENTRY.step,
      message: error.message,
    });
  }

  return {
    id: orgId,
    originalName,
    tombstoneName,
    tombstoneSlug,
  };
}
