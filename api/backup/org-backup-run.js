/* eslint-env node */
import { createVerifiedBackup } from '../_shared/backup-utils.js';
import {
  BACKUP_FILE_PREFIX,
  appendBackupHistory,
  buildBackupFilename,
  selectExpiredOrgBackups,
} from '../_shared/backup-history.js';
import { logSystemAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';

/**
 * How long one request keeps starting org backups. The hosting limits an API request to 45 seconds, so
 * an org that starts just before the budget ends still has time to finish.
 */
export const RUN_BUDGET_MS = 20000;

/** Deletes the given files and returns an error entry for each one that stayed. */
export async function deleteBackupFiles(storageDriver, keys) {
  const errors = [];
  for (const filename of keys) {
    try {
      await storageDriver.delete(filename);
    } catch (error) {
      errors.push({ stage: 'retention', filename, message: error?.message || 'retention_delete_failed' });
    }
  }
  return errors;
}

/**
 * Backs up one org, and only after the new file was read back and recorded, deletes that org's expired
 * files. Returns `{ succeeded, errors }`; never throws, so one org does not stop the others.
 */
export async function backupOrg({ supabase, storageDriver, env, orgId }) {
  const filename = buildBackupFilename(orgId);
  let history;
  try {
    const entry = await createVerifiedBackup({ client: supabase, storageDriver, env, orgId, filename });
    history = await appendBackupHistory(supabase, orgId, entry);
    await logSystemAuditEvent(supabase, {
      orgId,
      actionType: AUDIT_ACTIONS.BACKUP_CREATED,
      actionCategory: AUDIT_CATEGORIES.BACKUP,
      resourceType: 'backup',
      resourceId: filename,
      details: { filename, size_bytes: entry.size_bytes, total_records: entry.total_records },
      metadata: { backup_run: 'nightly' },
    });
  } catch (error) {
    const message = error?.message || 'backup_failed';
    const errors = [{ org_id: orgId, stage: 'backup', filename, message }];
    try {
      await appendBackupHistory(supabase, orgId, {
        type: 'backup',
        status: 'failed',
        timestamp: new Date().toISOString(),
        filename,
        size_bytes: 0,
        error_message: message,
      });
    } catch (historyError) {
      errors.push({ org_id: orgId, stage: 'history', message: historyError?.message || 'history_append_failed' });
    }
    return { succeeded: false, errors };
  }

  try {
    const files = await storageDriver.listByPrefix(`${BACKUP_FILE_PREFIX}${orgId}/`);
    const expired = selectExpiredOrgBackups({ files, history, orgId, verifiedKey: filename });
    const errors = await deleteBackupFiles(storageDriver, expired);
    return { succeeded: true, errors: errors.map((error) => ({ org_id: orgId, ...error })) };
  } catch (error) {
    return {
      succeeded: true,
      errors: [{ org_id: orgId, stage: 'retention', message: error?.message || 'retention_cleanup_failed' }],
    };
  }
}

/**
 * Backs up orgs in order until the time budget is spent, at least one. `next` is the id of the last org
 * done when orgs are left, for the next request to continue after, and null at the end of the list.
 */
export async function backupOrgGroup(orgIds, runOne, { budgetMs = RUN_BUDGET_MS, now = Date.now } = {}) {
  const startedAt = now();
  const results = { succeeded: 0, failed: 0, errors: [], next: null };
  for (const [index, orgId] of orgIds.entries()) {
    if (index > 0 && now() - startedAt >= budgetMs) {
      results.next = orgIds[index - 1];
      break;
    }
    const { succeeded, errors } = await runOne(orgId);
    if (succeeded) results.succeeded += 1;
    else results.failed += 1;
    // A backup that succeeded but left something undone (a file not deleted) is still a failure to see.
    if (succeeded) results.failed += errors.length;
    results.errors.push(...errors);
  }
  return results;
}
