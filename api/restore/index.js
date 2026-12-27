/* eslint-env node */
import { respondTrackedError, respondWithTracking } from '../_shared/error-events.js';
import { createSingleClient, readEnv, respond, resolveOrgId, parseRequestBody, ensureMembership, isAdminRole } from '../_shared/org-bff.js';
import { RestoreError, restoreOrgBackup } from '../_shared/backup-restore.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import { createActorClient, historyLogDeleteOptions } from '../_shared/history-actor.js';

function checkRestorePermission(orgSettings) {
  if (!orgSettings || !orgSettings.permissions) {
    return { allowed: false, reason: 'restore_not_configured' };
  }

  const permissions = typeof orgSettings.permissions === 'string'
    ? JSON.parse(orgSettings.permissions)
    : orgSettings.permissions;

  if (!permissions.backup_local_enabled) {
    return { allowed: false, reason: 'restore_not_enabled' };
  }

  return { allowed: true };
}

export default async function restore(context, req) {
  const env = readEnv(context);
  const supabase = createSingleClient(env);

  try {
    const body = parseRequestBody(req);
    const orgId = resolveOrgId(req, body);

    if (!orgId) {
      return respond(context, 400, { message: 'invalid_org_id' });
    }

    const authorization = req?.headers?.authorization || req?.headers?.Authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
    if (!token) {
      return respond(context, 401, { message: 'missing_bearer' });
    }

    const authResult = await supabase.auth.getUser(token);
    if (authResult.error || !authResult.data?.user?.id) {
      return respond(context, 401, { message: 'invalid_or_expired_token' });
    }

    const userId = authResult.data.user.id;
    const role = await ensureMembership(supabase, orgId, userId);
    if (!role || !isAdminRole(role)) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const { data: orgSettings, error: settingsError } = await supabase
      .from('organizations')
      .select('permissions')
      .eq('id', orgId)
      .maybeSingle();

    if (settingsError) {
      context.log?.error?.('restore failed to load org settings', { message: settingsError.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_settings', error: settingsError, orgId, userId });
    }

    const permissionCheck = checkRestorePermission(orgSettings);
    if (!permissionCheck.allowed) {
      return respond(context, 403, { message: permissionCheck.reason });
    }

    const filename = typeof body?.filename === 'string' ? body.filename.trim() : '';
    if (!filename) {
      return respond(context, 400, { message: 'missing_filename' });
    }

    // The restored rows carry the user to history_log (api/_shared/history-actor.js).
    const result = await restoreOrgBackup({
      supabase,
      actorClient: createActorClient(env, { userId, requestId: context.invocationId }, historyLogDeleteOptions('restore')),
      storageDriver: getStorageDriver('managed', null, env),
      env,
      orgId,
      filename,
      replaceExisting: body?.replace_existing === true,
    });

    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      userRole: role,
      actionType: AUDIT_ACTIONS.BACKUP_RESTORED,
      actionCategory: AUDIT_CATEGORIES.BACKUP,
      resourceType: 'backup',
      resourceId: filename,
      details: {
        records_restored: result.restored,
        records_replaced: result.replaced,
        previous_data_file: result.previous_data_file,
        unlinked_users: result.unlinked,
      },
    });

    return respond(context, 200, result);
  } catch (error) {
    if (error instanceof RestoreError) {
      return respondWithTracking(context, req, supabase, error.status, { message: error.code, ...error.facts }, { error });
    }
    context.log?.error?.('restore crashed', { message: error?.message, stack: error?.stack });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'restore_failed', error });
  }
}
