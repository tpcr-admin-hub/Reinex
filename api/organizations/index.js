/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { ensureMembership, isAdminRole, parseRequestBody, readEnv, resolveOrgId, respond } from '../_shared/org-bff.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';

/**
 * PATCH /api/organizations: the organisation's own row, for its admins and owner. The body names what to do:
 * - add_default_permissions: true - permissions missing from the organisation get their registry default;
 *   a permission that is already set keeps its value.
 * - verified: true - the setup check passed now.
 * Returns the resulting { permissions } and/or { verified_at }. No value of a permission can be sent here.
 */
export default async function organizations(context, req) {
  const adminConfig = readSupabaseAdminConfig(readEnv(context));
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);
  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  const userId = authResult.data?.user?.id;
  if (authResult.error || !userId) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (error) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error, orgId, userId });
  }
  if (!isAdminRole(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const addPermissions = body?.add_default_permissions === true;
  const verified = body?.verified === true;
  if (!addPermissions && !verified) {
    return respond(context, 400, { message: 'nothing_to_update' });
  }

  const result = {};
  if (addPermissions) {
    const { data, error } = await supabase.rpc('initialize_org_permissions', { p_org_id: orgId });
    if (error) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_update_permissions', error, orgId, userId });
    }
    result.permissions = data;
  }
  if (verified) {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('organizations')
      .update({ verified_at: now, updated_at: now })
      .eq('id', orgId)
      .select('verified_at')
      .single();
    if (error) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_record_verification', error, orgId, userId });
    }
    result.verified_at = data.verified_at;
  }
  return respond(context, 200, result);
}
