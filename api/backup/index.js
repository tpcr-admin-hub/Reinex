/* eslint-env node */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { createSingleClient, isValidOrgId, parseRequestBody, readEnv, respond } from '../_shared/org-bff.js';
import { getSupabaseAdminClient } from '../_shared/supabase-admin.js';
import { BACKUP_FILE_PREFIX, selectExpiredPurgedOrgBackups } from '../_shared/backup-history.js';
import { DUMP_PREFIX, outdatedDumps } from '../_shared/database-dumps.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { deleteExpiredClients } from '../_shared/client-retention.js';
import { backupOrg, backupOrgGroup, deleteBackupFiles } from './org-backup-run.js';

const ORG_PAGE_SIZE = 1000;
const SERVICE_KEY_HEADER = 'x-backup-service-key';

function getHeaderValue(req, name) {
  const headers = req?.headers || {};
  return headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()] || '';
}

/** Deletes the last backups of orgs purged 45 days ago or more. */
async function deletePurgedOrgBackups(supabase, storageDriver) {
  const files = await storageDriver.listByPrefix(BACKUP_FILE_PREFIX);
  const orgIds = [...new Set(files.map((file) => String(file.key).split('/')[1]).filter(isValidOrgId))];
  const { data: orgs, error } = await selectInChunks(
    () => supabase.from('organizations').select('id, purged_at').not('purged_at', 'is', null),
    'id',
    orgIds,
  );
  if (error) throw error;
  const purgedAtByOrg = new Map(orgs.map((org) => [org.id, org.purged_at]));
  return deleteBackupFiles(storageDriver, selectExpiredPurgedOrgBackups({ files, purgedAtByOrg }));
}

/**
 * Backs up a group of orgs, as many as fit the time budget, in id order. `{ after }` continues after
 * that org; the answer's `next` is the `after` of the next request, or null when every org is done.
 * The request that reaches the end also runs the retention: purged orgs, dumps of releases, clients, audit_log and email_log.
 */
export default async function backupRun(context, req) {
  const env = readEnv(context);

  try {
    const expectedServiceKey = env?.BACKUP_SERVICE_KEY;
    if (!expectedServiceKey) {
      context.log?.error?.('backup-run missing BACKUP_SERVICE_KEY');
      return respondTrackedError(context, req, getSupabaseAdminClient(env), {
        status: 500, message: 'server_misconfigured', error: 'missing_backup_service_key',
      });
    }

    const suppliedServiceKey = getHeaderValue(req, SERVICE_KEY_HEADER);
    const left = createHash('sha256').update(String(suppliedServiceKey || ''), 'utf8').digest();
    const right = createHash('sha256').update(String(expectedServiceKey), 'utf8').digest();
    if (!suppliedServiceKey || !timingSafeEqual(Buffer.from(left), Buffer.from(right))) {
      return respond(context, 401, { message: 'unauthorized' });
    }

    const supabase = createSingleClient(env);
    attachErrorTracking(context, req, supabase, { metadata: { endpoint: 'backup' } });
    const storageDriver = getStorageDriver('managed', null, env);

    const { after = null } = parseRequestBody(req) ?? {};
    if (after !== null && !isValidOrgId(after)) {
      return respond(context, 400, { message: 'invalid_after' });
    }

    // A purged org gets no new backups; its last ones stay until deletePurgedOrgBackups removes them.
    let orgQuery = supabase.from('organizations').select('id').is('purged_at', null);
    if (after) orgQuery = orgQuery.gt('id', after);
    const { data: orgs, error: orgError } = await orgQuery.order('id', { ascending: true }).limit(ORG_PAGE_SIZE);

    if (orgError) {
      context.log?.error?.('backup-run failed to load organizations', { message: orgError.message });
      return respondTracked(context, 500, { message: 'failed_to_load_organizations' }, undefined, { error: orgError });
    }

    const orgIds = orgs.map((org) => org.id);
    const results = await backupOrgGroup(orgIds, (orgId) => backupOrg({ supabase, storageDriver, env, orgId }));
    if (!results.next && orgIds.length === ORG_PAGE_SIZE) {
      results.next = orgIds.at(-1);
    }

    if (!results.next) {
      try {
        const errors = await deletePurgedOrgBackups(supabase, storageDriver);
        results.failed += errors.length;
        results.errors.push(...errors);
      } catch (cleanupError) {
        results.failed += 1;
        results.errors.push({ stage: 'retention', message: cleanupError?.message || 'retention_cleanup_failed' });
      }

      try {
        const dumps = outdatedDumps(await storageDriver.listByPrefix(DUMP_PREFIX), Date.now());
        const errors = await deleteBackupFiles(storageDriver, dumps);
        results.failed += errors.length;
        results.errors.push(...errors);
      } catch (dumpsError) {
        results.failed += 1;
        results.errors.push({ stage: 'dump_retention', message: dumpsError?.message || 'dump_retention_failed' });
      }

      // audit_log retention: each row's expiry (at least 24 months, set_audit_log_expiry) has passed.
      const { data: purgedAuditRows, error: auditPurgeError } = await supabase.rpc('purge_expired_audit_log');
      if (auditPurgeError) {
        results.failed += 1;
        results.errors.push({ stage: 'audit_log_retention', message: auditPurgeError.message });
      } else {
        results.audit_log_purged = Number(purgedAuditRows) || 0;
      }

      const { data: purgedEmails, error: emailPurgeError } = await supabase.rpc('purge_expired_email_log');
      if (emailPurgeError) {
        results.failed += 1;
        results.errors.push({ stage: 'email_log_retention', message: emailPurgeError.message });
      } else {
        results.email_log_purged = Number(purgedEmails) || 0;
      }

      try {
        const clients = await deleteExpiredClients(supabase, storageDriver);
        results.clients_deleted = clients.deleted;
        results.failed += clients.errors.length;
        results.errors.push(...clients.errors);
      } catch (clientsError) {
        results.failed += 1;
        results.errors.push({ stage: 'client_retention', message: clientsError?.message || 'client_retention_failed' });
      }
    }

    if (results.failed > 0) {
      context.log?.error?.('backup-run completed with failures', {
        failed: results.failed,
        succeeded: results.succeeded,
        errors: results.errors,
      });
    }

    return respond(context, 200, results, { 'Cache-Control': 'no-store' });
  } catch (error) {
    context.log?.error?.('backup-run crashed', { message: error?.message, stack: error?.stack });
    return respondTracked(context, 500, { message: 'backup_run_failed' }, undefined, { error });
  }
}
