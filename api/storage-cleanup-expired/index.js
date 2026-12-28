/* eslint-env node */
/**
 * Storage Cleanup Job
 * 
 * Finds organizations with expired grace periods and deletes their files from R2.
 *
 * POST /api/storage-cleanup-expired, with the service key in x-backup-service-key. Nothing calls it on
 * a schedule.
 */
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { readEnv, respond } from '../_shared/org-bff.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { AUDIT_ACTIONS, AUDIT_CATEGORIES, logSystemAuditEvent } from '../_shared/audit-log.js';
import { respondTrackedError } from '../_shared/error-events.js';
import { checkServiceKey } from '../_shared/service-key.js';

export default async function (context, req) {
  context.log('storage-cleanup-expired: job started');

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log.error('storage-cleanup-expired missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);

  const access = checkServiceKey(req, env);
  if (access === 'not_configured') {
    return respondTrackedError(context, req, supabase, {
      status: 500, message: 'server_misconfigured', error: 'missing_backup_service_key',
    });
  }
  if (access !== 'ok') {
    return respond(context, 401, { message: 'unauthorized' });
  }

  try {
    // Find all orgs with expired grace periods
    const { data: expiredOrgs, error: fetchError } = await supabase
      .from('organizations')
      .select('id, storage_profile, storage_grace_ends_at, permissions')
      .not('storage_grace_ends_at', 'is', null)
      .lt('storage_grace_ends_at', new Date().toISOString());

    if (fetchError) {
      context.log.error('Failed to fetch expired orgs', { message: fetchError.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_fetch_expired_orgs', error: fetchError });
    }

    if (!expiredOrgs || expiredOrgs.length === 0) {
      context.log('No expired grace periods found');
      return respond(context, 200, { 
        message: 'no_expired_grace_periods',
        processed: 0 
      });
    }

    context.log(`Found ${expiredOrgs.length} orgs with expired grace periods`);

    const results = [];

    // Process each expired org
    for (const org of expiredOrgs) {
      const { id: orgId, storage_profile: storageProfile, storage_grace_ends_at: graceEndsAt } = org;

      try {
        // Files are deleted only for managed storage that is still disconnected. An org's own storage
        // belongs to the org, and connected storage is in use whatever the grace date says.
        if (storageProfile?.mode === 'managed' && storageProfile.disconnected === true) {
          const driver = getStorageDriver('managed', {}, env);
          const prefix = `managed/${orgId}/`;
          const currentPermissions = (org?.permissions && typeof org.permissions === 'object')
            ? org.permissions
            : {};

          // The org is taken before any file is deleted, and only if it is as it was read: reconnecting
          // clears the grace date, so an org that reconnected meanwhile is not taken.
          const { data: claimed, error: claimError } = await supabase
            .from('organizations')
            .update({
              storage_profile: {},
              storage_grace_ends_at: null,
              permissions: {
                ...currentPermissions,
                storage_access_level: false,
              },
              updated_at: new Date().toISOString(),
            })
            .eq('id', orgId)
            .eq('storage_grace_ends_at', graceEndsAt)
            .eq('storage_profile->>disconnected', 'true')
            .select('id')
            .maybeSingle();

          if (claimError) {
            context.log.error(`Failed to update org ${orgId}`, { message: claimError.message });
            results.push({ org_id: orgId, status: 'update_failed' });
            continue;
          }
          if (!claimed) {
            results.push({ org_id: orgId, status: 'changed_skipped' });
            continue;
          }

          try {
            await driver.deletePrefix(prefix);
          } catch (deleteError) {
            // Give the org back as it was, so the next run deletes the rest.
            const { error: restoreError } = await supabase
              .from('organizations')
              .update({ storage_profile: storageProfile, storage_grace_ends_at: graceEndsAt, permissions: currentPermissions })
              .eq('id', orgId)
              .eq('storage_profile', '{}');
            if (restoreError) {
              context.log.error(`Failed to restore org ${orgId} after a failed deletion`, { message: restoreError.message });
            }
            throw deleteError;
          }

          results.push({ 
            org_id: orgId, 
            status: 'deleted', 
            grace_ended_at: graceEndsAt 
          });

          // The deletion is a system action: the audit row has no user (logSystemAuditEvent).
          try {
            await logSystemAuditEvent(supabase, {
              orgId,
              actionType: AUDIT_ACTIONS.STORAGE_FILES_DELETED,
              actionCategory: AUDIT_CATEGORIES.STORAGE,
              resourceType: 'files',
              resourceId: orgId,
              details: {
                grace_ended_at: graceEndsAt,
                storage_mode: 'managed',
                deleted_prefix: prefix,
              },
            });
          } catch (auditError) {
            context.log.error(`Failed to log audit event for ${orgId}`, { message: auditError.message });
          }

          context.log(`Successfully processed org ${orgId}`);
        } else {
          // Connected storage, the org's own storage or none: only clear the grace date.
          const { error: updateError } = await supabase
            .from('organizations')
            .update({
              storage_grace_ends_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', orgId)
            .eq('storage_grace_ends_at', graceEndsAt);

          if (updateError) {
            context.log.error(`Failed to clear grace period for ${orgId}`, { message: updateError.message });
          }

          results.push({ 
            org_id: orgId, 
            status: storageProfile?.mode === 'managed' ? 'connected_skipped' : 'byos_skipped', 
            grace_ended_at: graceEndsAt 
          });
        }
      } catch (orgError) {
        context.log.error(`Error processing org ${orgId}`, {
          message: orgError?.message,
          stack: orgError?.stack,
        });
        results.push({ 
          org_id: orgId, 
          status: 'error'
        });
      }
    }

    const deletedCount = results.filter(r => r.status === 'deleted').length;
    const failedCount = results.filter(r => r.status === 'error' || r.status === 'update_failed').length;

    context.log('Cleanup job completed', {
      total: expiredOrgs.length,
      deleted: deletedCount,
      failed: failedCount,
    });

    return respond(context, 200, {
      message: 'cleanup_completed',
      processed: expiredOrgs.length,
      deleted: deletedCount,
      failed: failedCount,
      results,
    });
  } catch (error) {
    context.log.error('Cleanup job failed', {
      message: error?.message,
      stack: error?.stack,
    });
    return respondTrackedError(context, req, supabase, {
      status: 500,
      message: 'cleanup_job_failed',
      error,
      metadata: { action: 'storage_cleanup_expired' },
    });
  }
}
