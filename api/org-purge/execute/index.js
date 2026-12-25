/* eslint-env node */
/**
 * POST /api/org-purge/execute
 *
 * Step 2 of the two-step org purge workflow. IRREVERSIBLE.
 *
 * Responsibilities:
 *   1. Verify the caller is an AAL2 system admin.
 *      Say why the org is deleted: for a farm that leaves, the dates its export was delivered and its
 *      agreement was signed (../departure.js). A refusal leaves the plan usable.
 *   2. Fetch the plan from active_routing by plan_id + category='org_purge_plan'.
 *   3. Enforce expiry (expires_at check).
 *   4. Verify the challenge: SHA-256(incoming_token) must match routing_info.challenge_hash.
 *   5. Claim the plan: DELETE the active_routing row (single-use — on success OR failure). Only the
 *      request whose DELETE removed it goes on, so a plan never runs twice at the same time.
 *   6. Re-resolve the live org name and check org_name_confirm matches (human gate).
 *   7. Re-run drift checks to catch schema changes in the last 15 minutes.
 *   8. Delete the org's files in managed storage (R2) first; on failure stop with 502 and delete
 *      no row (owner decision 2026-12-16: no orphaned files). Then execute phases 1–14:
 *        Phase 1–13 + 14.1–14.3: hard DELETE per manifest entry.
 *        Phase 14.4: tombstone UPDATE on organizations row.
 *      When the time of one request is over, the plan is put back and the answer is
 *      { status: 'in_progress' }: the console sends the same request again and the purge goes on.
 *   9. Write the permanent audit_log entry (org_id = tombstone UUID — FK is valid).
 *  10. Return the full execute response.
 *
 * See README Sections 6, 7, 9, and 14 for the full contract.
 */

import { respondWithTracking } from '../../_shared/error-events.js';
import { createHash } from 'node:crypto';
import { resolveBearerAuthorization } from '../../_shared/http.js';
import {
  createSingleClient,
  ensureSystemAdmin,
  isValidOrgId,
  parseRequestBody,
  readEnv,
  respond,
} from '../../_shared/org-bff.js';
import { logAuditEvent } from '../../_shared/audit-log.js';
import { runDriftChecks } from '../drift-check.js';
import { executePhases } from '../execute-phases.js';
import { readDeparture } from '../departure.js';
import { MANIFEST_VERSION } from '../purge-manifest.js';
import { createActorClient, historyLogDeleteOptions } from '../../_shared/history-actor.js';

const ACTIVE_ROUTING_CATEGORY = 'org_purge_plan';
// A request is cut off after 45 seconds; the last batch and the answer need the rest.
const RUN_BUDGET_MS = 25_000;
const CONTINUE_TTL_MS = 15 * 60 * 1000;

/** Adds the rows this run deleted to those of the runs before it. */
function addCounts(previous, current) {
  const total = { ...previous };
  for (const [table, count] of Object.entries(current)) total[table] = (total[table] || 0) + count;
  return total;
}

// ─── Azure Function handler ───────────────────────────────────────────────────

export default async function executePurge(context, req) {
  if (req.method !== 'POST') {
    return respond(context, 405, { error: 'METHOD_NOT_ALLOWED' });
  }

  const startTime = Date.now();
  const env = readEnv(context);
  const client = createSingleClient(env);
  const authorization = resolveBearerAuthorization(req);

  // 1. Auth: AAL2 + is_system_admin.
  let admin;
  try {
    admin = await ensureSystemAdmin(req, client, authorization, { context });
  } catch (err) {
    return respondWithTracking(context, req, client, err.statusCode ?? 403, { error: err.message }, { error: err });
  }

  // 2. Parse + validate request body.
  const body = parseRequestBody(req);
  const planId = typeof body?.plan_id === 'string' ? body.plan_id.trim() : '';
  const challengeToken = typeof body?.challenge === 'string' ? body.challenge.trim() : '';
  const orgNameConfirm = typeof body?.org_name_confirm === 'string' ? body.org_name_confirm : '';

  if (!isValidOrgId(planId)) {
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: 'PLAN_NOT_FOUND' });
  }
  if (!challengeToken || !orgNameConfirm) {
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: 'MISSING_FIELDS' });
  }

  const { departure, error: departureError } = readDeparture(body?.departure);
  if (departureError) {
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: departureError });
  }

  const challengeSecret = env.ORG_PURGE_CHALLENGE_SECRET;
  if (!challengeSecret || challengeSecret.length < 32) {
    context.log?.error?.('[org-purge/execute] ORG_PURGE_CHALLENGE_SECRET is missing or too short');
    return respondWithTracking(context, req, client, 500, { error: 'SERVER_MISCONFIGURED' });
  }

  // 3. Fetch plan from active_routing (single DB read, works across all instances).
  const { data: planRow, error: planFetchError } = await client
    .from('active_routing')
    .select('id, org_id, routing_info, expires_at')
    .eq('id', planId)
    .eq('category', ACTIVE_ROUTING_CATEGORY)
    .maybeSingle();

  if (planFetchError || !planRow) {
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: 'PLAN_NOT_FOUND' });
  }

  // 4. Enforce expiry.
  if (new Date(planRow.expires_at).getTime() < Date.now()) {
    // Clean up the stale row as a courtesy (best-effort).
    await client.from('active_routing').delete().eq('id', planId);
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: 'CHALLENGE_EXPIRED' });
  }

  const orgId = planRow.org_id;
  const storedHash = planRow.routing_info?.challenge_hash;
  const storedRowCounts = planRow.routing_info?.row_counts ?? {};

  // 5. Compare SHA-256(incoming challenge) against the stored hash.
  //    The row is deleted REGARDLESS of whether validation passes — single-use enforcement.
  const incomingHash = createHash('sha256').update(challengeToken).digest('hex');
  const challengeValid = typeof storedHash === 'string' && incomingHash === storedHash;

  // Atomic single-use: delete the plan row before proceeding (prevents replay on any outcome).
  const { data: claimed, error: deleteError } = await client
    .from('active_routing')
    .delete()
    .eq('id', planId)
    .select('id');

  if (deleteError) {
    return respondWithTracking(context, req, client, 500, { error: 'INTERNAL_ERROR' }, { error: deleteError, orgId });
  }
  if (!claimed.length) {
    return respond(context, 409, { error: 'ORG_PURGE_IN_PROGRESS', hint: 'Another request is running this plan. Wait and retry.' });
  }

  if (!challengeValid) {
    return respond(context, 400, { error: 'EXECUTE_VALIDATION_FAILED', reason: 'CHALLENGE_INVALID' });
  }

  // 6. Org name confirmation — re-query the live org to get the current name.
  // This is the final human gate before irreversible deletion.
  const { data: liveOrg, error: orgQueryError } = await client
    .from('organizations')
    .select('id, name')
    .eq('id', orgId)
    .maybeSingle();

  if (orgQueryError || !liveOrg) {
    return respond(context, 404, { error: 'ORG_NOT_FOUND' });
  }

  if (liveOrg.name.startsWith('PURGED:')) {
    return respond(context, 409, { error: 'ORG_ALREADY_PURGED' });
  }

  // Exact case-sensitive match required.
  if (orgNameConfirm !== liveOrg.name) {
    return respond(context, 400, {
      error: 'EXECUTE_VALIDATION_FAILED',
      reason: 'ORG_NAME_MISMATCH',
    });
  }

  const orgName = liveOrg.name; // Canonical name captured before tombstone.

  // 7. Re-run drift checks to catch schema changes in the last 15 minutes.
  //    Backup guard is force-skipped here (it was already validated at prepare time).
  const reDriftResult = await runDriftChecks(client, orgId, { forceSkipBackupCheck: true });
  if (!reDriftResult.passed) {
    context.log?.warn?.('[org-purge/execute] re-drift check failed', reDriftResult.blocking);
    return respond(context, 400, {
      error: 'DRIFT_CHECK_FAILED',
      hint: 'A check that passed at prepare fails now. Fix what `checks` says and run prepare again.',
      checks: reDriftResult.blocking,
    });
  }

  // 8. Execute all 14 phases (phases 1–13 hard delete, 8 storage-aware, 14 tombstone).
  context.log?.info?.('[org-purge/execute] starting phase runner', { orgId, planId, adminId: admin.userId });

  // The deletions carry the system admin to history_log (api/_shared/history-actor.js).
  const purgeClient = createActorClient(env, { userId: admin.userId, requestId: context.invocationId }, historyLogDeleteOptions('org_purge'));
  const { aborted, finished, deletedCounts: runCounts, tombstonedOrg, phaseErrors, storage } =
    await executePhases(purgeClient, orgId, orgName, env, { deadline: startTime + RUN_BUDGET_MS });
  const deletedCounts = addCounts(planRow.routing_info?.deleted_counts, runCounts);

  if (aborted) {
    // No row was deleted: the org stays as it was, except for the files already removed. Run
    // prepare again once storage works. The details go to the support event.
    return respondWithTracking(context, req, client, 502, { error: 'ORG_PURGE_STORAGE_FAILED' }, {
      error: new Error(storage.error),
      orgId,
      metadata: { action: 'org_purge_storage', prefixes: storage.prefixes, deleted: storage.deleted },
    });
  }

  if (phaseErrors.length) {
    // The org keeps its name and is not marked as purged; what was deleted stays deleted.
    return respondWithTracking(context, req, client, 500, {
      error: 'ORG_PURGE_INCOMPLETE',
      hint: 'Some rows were not deleted. Prepare and execute the purge again.',
      deleted_counts: deletedCounts,
    }, {
      error: new Error(`${phaseErrors[0].table}: ${phaseErrors[0].message}`),
      orgId,
      metadata: { action: 'org_purge_rows', phase_errors: phaseErrors, deleted_counts: deletedCounts },
    });
  }

  if (!finished) {
    const { error: continueError } = await client.from('active_routing').insert({
      id: planId,
      org_id: orgId,
      category: ACTIVE_ROUTING_CATEGORY,
      routing_info: { ...planRow.routing_info, deleted_counts: deletedCounts },
      expires_at: new Date(Date.now() + CONTINUE_TTL_MS).toISOString(),
      created_by: admin.userId,
    });
    if (continueError) {
      return respondWithTracking(context, req, client, 500, {
        error: 'ORG_PURGE_INCOMPLETE',
        hint: 'Some rows were not deleted. Prepare and execute the purge again.',
        deleted_counts: deletedCounts,
      }, { error: continueError, orgId });
    }
    return respond(context, 200, { status: 'in_progress', org_id: orgId, org_name: orgName, deleted_counts: deletedCounts });
  }

  // 9. Write the permanent audit_log entry.
  //    org_id = tombstone UUID (the row still exists, FK is valid).
  let auditLogEventId = null;
  try {
    auditLogEventId = await logAuditEvent(client, {
      orgId,               // FK resolves to the tombstone row.
      userId:    admin.userId,
      userEmail: admin.email,
      userRole:  'system_admin',
      actionType:     'system_admin.org_purge_executed',
      actionCategory: 'admin_control',
      resourceType:   'organization',
      resourceId:     orgId,
      details: {
        reason:               typeof body.reason === 'string' ? body.reason.trim() : null,
        departure,
        original_org_name:    orgName,
        tombstone_name:       tombstonedOrg.tombstoneName,
        tombstone_slug:       tombstonedOrg.tombstoneSlug,
        manifest_version:     MANIFEST_VERSION,
        deleted_counts:       deletedCounts,
        storage_prefixes:     storage.prefixes,
        storage_deleted:      storage.deleted,
        storage_byos_kept:    storage.byosFilesKept,
        storage_skipped:      storage.skipped,
        phase_errors:         phaseErrors,
        before_state: {
          original_org_name: orgName,
          row_counts:        storedRowCounts,
        },
      },
    });
  } catch (auditErr) {
    // Audit failure must NEVER block the response — the purge already happened.
    context.log?.error?.('[org-purge/execute] audit log failed', { message: auditErr?.message });
  }

  // 10. (Plan already consumed in step 5 via DB DELETE.)

  const durationMs = Date.now() - startTime;

  context.log?.info?.('[org-purge/execute] completed', {
    orgId, orgName, durationMs, planId, adminId: admin.userId,
    phaseErrorCount: phaseErrors.length,
    storageDeleted: storage.deleted,
  });

  return respond(context, 200, {
    status:           'done',
    org_id:           orgId,
    org_name:         orgName,
    purged_at:        new Date().toISOString(),
    duration_ms:      durationMs,
    manifest_version: MANIFEST_VERSION,
    deleted_counts:   deletedCounts,
    tombstoned_org: {
      id:             tombstonedOrg.id,
      original_name:  tombstonedOrg.originalName,
      tombstone_name: tombstonedOrg.tombstoneName,
      tombstone_slug: tombstonedOrg.tombstoneSlug,
    },
    storage: {
      prefixes:        storage.prefixes,
      deleted:         storage.deleted,
      byos_files_kept: storage.byosFilesKept,
      skipped:         storage.skipped,
    },
    phase_errors:      phaseErrors,
    audit_log_event_id: auditLogEventId,
  });
}
