/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureMembership,
  isAdminRole,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import { logTenantAuditEvent } from '../_shared/tenant-audit.js';

const SETTINGS_KEY = 'student_tags';

/** The change each method makes, and the response field that holds the tag it changed. */
const CHANGE_BY_METHOD = {
  POST: { action: 'create', resultKey: 'created' },
  PUT: { action: 'rename', resultKey: 'updated' },
  DELETE: { action: 'delete', resultKey: 'deleted' },
};

function normalizeTagEntries(candidate) {
  if (!Array.isArray(candidate)) {
    return [];
  }

  const normalized = [];
  const seen = new Set();

  for (const entry of candidate) {
    if (!entry) {
      continue;
    }

    if (typeof entry === 'object') {
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (id && name && !seen.has(id)) {
        seen.add(id);
        normalized.push({ id, name });
      }
      continue;
    }

    if (typeof entry === 'string') {
      const value = entry.trim();
      if (value && !seen.has(value)) {
        seen.add(value);
        normalized.push({ id: value, name: value });
      }
    }
  }

  return normalized;
}

async function loadExistingTags(client, orgId) {
  const { data, error } = await withOrgScope(client, 'Settings', orgId)
    .select('settings_value')
    .eq('key', SETTINGS_KEY)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') {
    throw error;
  }

  const payload = data?.settings_value ?? [];
  return normalizeTagEntries(Array.isArray(payload) ? payload : payload?.tags);
}

export default async function (context, req) {
  context.log?.info?.('settings-student-tags: request received', { method: req.method });

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('settings-student-tags: missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('settings-student-tags: missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);

  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('settings-student-tags: failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    context.log?.warn?.('settings-student-tags: token did not resolve to user');
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST,PUT,DELETE' });
  }

  const body = method === 'GET'
    ? {}
    : parseJsonBodyWithLimit(req, 16 * 1024, { mode: 'observe', context, endpoint: 'settings-student-tags' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, authResult.data.user.id);
  } catch (membershipError) {
    context.log?.error?.('settings-student-tags: failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId: authResult.data.user.id,
    });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'GET') {
    try {
      const tags = await loadExistingTags(supabase, orgId);
      return respond(context, 200, { tags }, { 'Cache-Control': 'no-store' });
    } catch (error) {
      context.log?.error?.('settings-student-tags: failed to load tags', { message: error?.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_tags', error, orgId });
    }
  }

  if (!isAdminRole(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const tagId = normalizeString(body?.tag_id);
  if (method !== 'POST' && !UUID_PATTERN.test(tagId)) {
    return respond(context, 400, { message: 'invalid_tag_id' });
  }
  const name = normalizeString(body?.name);
  if (method !== 'DELETE') {
    if (!name) {
      return respond(context, 400, { message: 'missing_tag_name' });
    }
    if (name.length > 120) {
      return respond(context, 400, { message: 'tag_name_too_long' });
    }
  }

  // The change is made in the database on the catalog as it is now (change_student_tags), so two
  // users changing tags at the same time both keep their change.
  const { data: result, error: changeError } = await supabase.rpc('change_student_tags', {
    p_org_id: orgId,
    p_action: CHANGE_BY_METHOD[method].action,
    p_tag_id: method === 'POST' ? null : tagId,
    p_name: method === 'DELETE' ? null : name,
  });
  if (changeError) {
    if (changeError.message === 'tag_already_exists') {
      return respond(context, 409, { message: 'tag_already_exists' });
    }
    if (changeError.message === 'tag_not_found') {
      return respond(context, 404, { message: 'tag_not_found' });
    }
    context.log?.error?.('settings-student-tags: failed to change the tags', { message: changeError.message, method });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_save_tag', error: changeError, orgId });
  }

  await logTenantAuditEvent(supabase, {
    orgId, actorUserId: authResult.data.user.id, eventType: `settings.student_tag_${CHANGE_BY_METHOD[method].action}`, actionCategory: 'settings',
    resourceType: 'student_tag', resourceId: result.tag?.id || tagId || null,
    details: method === 'DELETE' ? { student_count: Number(result.students_updated) || 0 } : null,
  });
  return respond(context, 200, {
    tags: normalizeTagEntries(result.tags),
    [CHANGE_BY_METHOD[method].resultKey]: result.tag,
    ...(method === 'DELETE' ? { students_updated: result.students_updated } : {}),
  });
}
