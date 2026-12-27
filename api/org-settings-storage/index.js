/* eslint-env node */
/**
 * Organization Storage Profile API
 * 
 * Cross-system storage configuration endpoint.
 * 
 * GET: Read storage profile (all org members; the access keys are never returned)
 * POST: Update storage profile (admin/owner only)
 */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminRole,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
} from '../_shared/org-bff.js';
import {
  validateStorageProfile,
  normalizeStorageProfile,
} from '../cross-platform/storage-config/index.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import { encryptStorageProfile, decryptStorageProfile } from '../_shared/storage-encryption.js';
import { hasMaskedKeys, restoreMaskedKeys, toPublicStorageProfile } from '../_shared/storage-profile-view.js';

/**
 * What saving or reconnecting storage changes besides the profile: the deletion date is removed, so
 * storage-cleanup-expired never deletes files of an org that has its storage back, and the access
 * level from before the grace period returns.
 */
function endGracePeriod(org) {
  const permissions = org?.permissions || {};
  if (permissions.storage_access_level !== 'read_only_grace') return { storage_grace_ends_at: null };
  // An org whose grace period did not record the earlier level had managed storage.
  const { access_level_before_grace: earlier = 'managed_only' } = org?.storage_profile || {};
  return { storage_grace_ends_at: null, permissions: { ...permissions, storage_access_level: earlier } };
}

export default async function (context, req) {
  context.log?.info?.('org-settings/storage: request received', { method: req.method });

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('org-settings/storage missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('org-settings/storage missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);

  // Validate token
  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('org-settings/storage failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;

  // Parse request body for POST
  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  // Verify membership
  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('org-settings/storage failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId });
  }

  if (!role) {
    return respond(context, 403, { message: 'not_a_member' });
  }

  // GET: All org members can read storage profile
  if (req.method === 'GET') {
    const { data: orgSettings, error } = await supabase
      .from('organizations')
      .select('storage_profile')
      .eq('id', orgId)
      .maybeSingle();

    if (error) {
      context.log?.error?.('org-settings/storage failed to load storage_profile', { 
        message: error.message,
        orgId,
      });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_storage_profile', error, orgId, userId });
    }

    const storageProfile = orgSettings?.storage_profile || null;

    const profileToReturn = toPublicStorageProfile(storageProfile);

    // Check if disconnected
    const isDisconnected = profileToReturn?.disconnected === true;

    context.log?.info?.('org-settings/storage loaded successfully', { 
      orgId,
      hasProfile: Boolean(profileToReturn),
      mode: profileToReturn?.mode || null,
      disconnected: isDisconnected,
      role: role,
    });

    return respond(context, 200, {
      storage_profile: profileToReturn,
      is_disconnected: isDisconnected,
    }, { 'Cache-Control': 'no-store' });
  }

  // POST: Admin/Owner only can update storage profile
  if (req.method === 'POST') {
    if (!isAdminRole(role)) {
      context.log?.warn?.('org-settings/storage non-admin attempted update', { orgId, userId, role });
      return respond(context, 403, { message: 'admin_or_owner_required' });
    }

    const rawProfile = body?.storage_profile;
    if (!rawProfile) {
      return respond(context, 400, { message: 'missing_storage_profile' });
    }

    const { data: currentOrg, error: loadError } = await supabase
      .from('organizations')
      .select('storage_profile, permissions')
      .eq('id', orgId)
      .maybeSingle();
    if (loadError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_storage_profile', error: loadError, orgId, userId });
    }

    // Normalize the profile
    let normalizedProfile = normalizeStorageProfile(rawProfile);
    if (normalizedProfile && hasMaskedKeys(normalizedProfile)) {
      let stored;
      try {
        stored = decryptStorageProfile(currentOrg?.storage_profile, env);
      } catch (error) {
        return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_storage_profile', error, orgId, userId });
      }
      normalizedProfile = restoreMaskedKeys(normalizedProfile, stored);
      if (!normalizedProfile) {
        return respond(context, 400, { message: 'storage_keys_required' });
      }
    }
    if (!normalizedProfile) {
      return respond(context, 400, { 
        message: 'invalid_storage_profile_structure',
        details: 'storage_profile_must_be_an_object_with_valid_mode_and_configuration',
      });
    }

    // Validate the normalized profile
    const validation = validateStorageProfile(normalizedProfile);
    if (!validation.valid) {
      context.log?.warn?.('org-settings/storage validation failed', {
        orgId,
        userId,
        errors: validation.errors,
      });
      return respond(context, 400, {
        message: 'validation_failed',
        errors: validation.errors,
      });
    }

    // Add metadata and ensure disconnected flag is removed
    const profileToSave = {
      ...normalizedProfile,
      disconnected: false,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    };

    // Encrypt BYOS credentials before saving to database
    const encryptedProfile = encryptStorageProfile(profileToSave, env);

    // Update the existing organizations row
    const { error: updateError } = await supabase
      .from('organizations')
      .update({
        storage_profile: encryptedProfile,
        ...endGracePeriod(currentOrg),
        updated_at: new Date().toISOString(),
      })
      .eq('id', orgId);

    if (updateError) {
      context.log?.error?.('org-settings/storage failed to save storage_profile', {
        message: updateError.message,
        code: updateError.code,
        orgId,
        userId,
      });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_save_storage_profile', error: updateError, orgId, userId });
    }

    context.log?.info?.('org-settings/storage updated successfully', {
      orgId,
      userId,
      mode: profileToSave.mode,
    });

    // Log audit event
    try {
      await logAuditEvent(supabase, {
        orgId,
        userId,
        userEmail: authResult.data.user.email,
        userRole: role,
        actionType: AUDIT_ACTIONS.STORAGE_CONFIGURED,
        actionCategory: AUDIT_CATEGORIES.STORAGE,
        resourceType: 'storage_profile',
        resourceId: orgId,
        details: {
          mode: profileToSave.mode,
          provider: profileToSave.mode === 'byos' ? profileToSave.byos?.provider : 'managed',
        },
      });
    } catch (auditError) {
      context.log?.error?.('Failed to log audit event', { message: auditError.message });
    }

    return respond(context, 200, {
      storage_profile: toPublicStorageProfile(profileToSave),
    });
  }

  // DELETE: Admin/Owner only can disconnect storage configuration
  if (req.method === 'DELETE') {
    if (!isAdminRole(role)) {
      context.log?.warn?.('org-settings/storage non-admin attempted delete', { orgId, userId, role });
      return respond(context, 403, { message: 'admin_or_owner_required' });
    }

    const { data: orgSettings, error: loadError } = await supabase
      .from('organizations')
      .select('storage_profile, permissions')
      .eq('id', orgId)
      .maybeSingle();
    if (loadError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_storage_profile', error: loadError, orgId, userId });
    }

    const currentProfile = orgSettings?.storage_profile;
    if (!currentProfile?.mode) {
      return respond(context, 400, { message: 'storage_not_configured' });
    }

    // Mark as disconnected while preserving configuration
    // For BYOS: User can keep read-only access if they want
    // For managed: Triggers grace period in separate endpoint
    const disconnectedProfile = {
      ...currentProfile,
      disconnected: true,
      disconnected_at: new Date().toISOString(),
      disconnected_by: userId,
    };

    const { error: deleteError } = await supabase
      .from('organizations')
      .update({
        storage_profile: disconnectedProfile,
        updated_at: new Date().toISOString(),
      })
      .eq('id', orgId);

    if (deleteError) {
      context.log?.error?.('org-settings/storage failed to disconnect storage', {
        message: deleteError.message,
        code: deleteError.code,
        orgId,
        userId,
      });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_disconnect_storage', error: deleteError, orgId, userId });
    }

    context.log?.info?.('org-settings/storage disconnected successfully', {
      orgId,
      userId,
      mode: currentProfile.mode,
    });

    // Log audit event
    try {
      await logAuditEvent(supabase, {
        orgId,
        userId,
        userEmail: authResult.data.user.email,
        userRole: role,
        actionType: AUDIT_ACTIONS.STORAGE_DISCONNECTED,
        actionCategory: AUDIT_CATEGORIES.STORAGE,
        resourceType: 'storage_profile',
        resourceId: orgId,
        details: {
          mode: currentProfile.mode,
          provider: currentProfile.mode === 'byos' ? currentProfile.byos?.provider : 'managed',
          can_reconnect: true,
        },
      });
    } catch (auditError) {
      context.log?.error?.('Failed to log audit event', { message: auditError.message });
    }

    return respond(context, 200, {
      message: 'storage_disconnected',
    });
  }

  // PATCH: Admin/Owner only can reconnect (remove disconnected flag)
  if (req.method === 'PATCH') {
    if (!isAdminRole(role)) {
      context.log?.warn?.('org-settings/storage non-admin attempted reconnect', { orgId, userId, role });
      return respond(context, 403, { message: 'admin_or_owner_required' });
    }

    const { data: orgSettings, error: loadError } = await supabase
      .from('organizations')
      .select('storage_profile, permissions')
      .eq('id', orgId)
      .maybeSingle();
    if (loadError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_storage_profile', error: loadError, orgId, userId });
    }

    const currentProfile = orgSettings?.storage_profile;
    if (!currentProfile?.mode) {
      return respond(context, 400, { message: 'storage_not_configured' });
    }

    if (!currentProfile.disconnected) {
      return respond(context, 400, { message: 'storage_already_connected' });
    }

    // Remove disconnected flags
    const reconnectedProfile = {
      ...currentProfile,
      disconnected: false,
      reconnected_at: new Date().toISOString(),
      reconnected_by: userId,
    };

    // Remove old disconnection metadata
    delete reconnectedProfile.disconnected_at;
    delete reconnectedProfile.disconnected_by;
    delete reconnectedProfile.access_level_before_grace;

    // Only while it is still disconnected: the cleanup job may have taken the org since the read.
    const { data: reconnected, error: updateError } = await supabase
      .from('organizations')
      .update({
        storage_profile: reconnectedProfile,
        ...endGracePeriod(orgSettings),
        updated_at: new Date().toISOString(),
      })
      .eq('id', orgId)
      .eq('storage_profile->>disconnected', 'true')
      .select('id')
      .maybeSingle();

    if (updateError) {
      context.log?.error?.('org-settings/storage failed to reconnect storage', {
        message: updateError.message,
        code: updateError.code,
        orgId,
        userId,
      });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_reconnect_storage', error: updateError, orgId, userId });
    }

    if (!reconnected) {
      return respond(context, 409, { message: 'storage_changed' });
    }

    context.log?.info?.('org-settings/storage reconnected successfully', {
      orgId,
      userId,
      mode: currentProfile.mode,
    });

    // Log audit event
    try {
      await logAuditEvent(supabase, {
        orgId,
        userId,
        userEmail: authResult.data.user.email,
        userRole: role,
        actionType: AUDIT_ACTIONS.STORAGE_RECONNECTED,
        actionCategory: AUDIT_CATEGORIES.STORAGE,
        resourceType: 'storage_profile',
        resourceId: orgId,
        details: {
          mode: currentProfile.mode,
          provider: currentProfile.mode === 'byos' ? currentProfile.byos?.provider : 'managed',
        },
      });
    } catch (auditError) {
      context.log?.error?.('Failed to log audit event', { message: auditError.message });
    }

    return respond(context, 200, {
      storage_profile: toPublicStorageProfile(reconnectedProfile),
      message: 'storage_reconnected',
    });
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}
