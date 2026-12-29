/* eslint-env node */
import { loadActorNames } from '../_shared/actor-names.js';
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { formatLocalDateTime } from '../_shared/local-time.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';

const DEFAULT_LIMIT = 120;
const MAX_LIMIT = 250;

function normalizeLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.floor(parsed), MAX_LIMIT);
}

function getActor(entry, names) {
  return names.get(entry?.actor_user_id) || normalizeString(entry?.actor_email) || 'מערכת';
}

/** The entries that may be about the employee: by the card, or by its account for a change of role. */
function entriesAbout(employee) {
  return [
    `resource_id.eq.${employee.id}`,
    ...['instructor_employee_id', 'entity_id', 'employee_id', 'link_to_employee_id'].map((key) => `details->>${key}.eq.${employee.id}`),
    ...(employee.user_id ? [`details->>target_user_id.eq.${employee.user_id}`] : []),
  ].join(',');
}

function isRelevantEntry(entry, { id: employeeId, user_id: accountId }) {
  const details = entry?.details && typeof entry.details === 'object' ? entry.details : {};
  const resourceType = normalizeString(entry?.resource_type).toLowerCase();
  const resourceId = normalizeString(entry?.resource_id);
  const actionCategory = normalizeString(entry?.action_category).toLowerCase();

  if (resourceType === 'instructor' && resourceId === employeeId) {
    return true;
  }

  if (actionCategory === 'calendar' && normalizeString(details?.instructor_employee_id) === employeeId) {
    return true;
  }

  if (actionCategory === 'files'
    && normalizeString(details?.entity_type).toLowerCase() === 'instructor'
    && normalizeString(details?.entity_id) === employeeId) {
    return true;
  }

  if (actionCategory === 'membership') {
    return normalizeString(details?.employee_id) === employeeId
      || normalizeString(details?.link_to_employee_id) === employeeId
      || resourceId === employeeId
      || Boolean(accountId && details?.target_user_id === accountId);
  }

  return false;
}

function mapFamily(entry) {
  const actionCategory = normalizeString(entry?.action_category).toLowerCase();
  if (actionCategory === 'calendar') return 'operational';
  if (actionCategory === 'files') return 'documents';
  return 'system';
}

function buildSubtitle(entry) {
  const details = entry?.details && typeof entry.details === 'object' ? entry.details : {};
  const actionType = normalizeString(entry?.event_type).toLowerCase();

  if (actionType === 'calendar.instance_created' || actionType === 'calendar.instance_updated' || actionType === 'calendar.instance_cancelled') {
    const dateTime = details.datetime_start ? formatLocalDateTime(details.datetime_start) : '';
    return [normalizeString(details?.action_label_he), dateTime].filter(Boolean).join(' • ');
  }

  if (actionType === 'file.uploaded' || actionType === 'document.updated' || actionType === 'file.deleted') {
    return 'מסמך עובד';
  }

  return normalizeString(details?.action_label_he);
}

export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    return respond(context, 405, { message: 'method_not_allowed' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('employee-activity missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig, {
    global: { headers: { 'Cache-Control': 'no-store' } },
  });

  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('employee-activity failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  const body = parseJsonBodyWithLimit(req, 48 * 1024, { mode: 'observe', context, endpoint: 'employee-activity' });
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('employee-activity failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const employeeId = normalizeString(req?.query?.employee_id || body?.employee_id);
  if (!employeeId) {
    return respond(context, 400, { message: 'missing_employee_id' });
  }

  const { data: employee, error: employeeError } = await withOrgScope(supabase, 'Employees', orgId)
    .select('id, user_id, first_name, last_name')
    .eq('id', employeeId)
    .maybeSingle();

  if (employeeError) {
    context.log?.error?.('employee-activity failed to load employee', { message: employeeError.message, employeeId });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_employee', error: employeeError, orgId, userId });
  }
  if (!employee) {
    return respond(context, 404, { message: 'employee_not_found' });
  }

  if (!isAdminOrOffice(role) && employee.user_id !== userId) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const limit = normalizeLimit(req?.query?.limit || body?.limit);
  const { data: auditRows, error: auditError } = await supabase
    .from('audit_log')
    .select('id, actor_user_id, actor_email, actor_role, event_type, action_category, resource_type, resource_id, details, created_at')
    .eq('org_id', orgId)
    .or(entriesAbout(employee))
    .order('created_at', { ascending: false })
    .limit(limit * 4);

  if (auditError) {
    context.log?.error?.('employee-activity failed to query audit log', { message: auditError.message, employeeId });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_activity', error: auditError, orgId, userId });
  }

  const relevantRows = (auditRows || [])
    .filter((entry) => isRelevantEntry(entry, employee))
    .slice(0, limit);
  const { names, error: namesError } = await loadActorNames(supabase, relevantRows.map((entry) => entry.actor_user_id));
  if (namesError) {
    context.log?.error?.('employee-activity failed to load actor names', { message: namesError.message, employeeId });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_activity', error: namesError, orgId, userId });
  }

  const items = relevantRows
    .map((entry) => ({
      id: entry.id,
      event_family: mapFamily(entry),
      event_type: entry.event_type,
      occurred_at: entry.created_at,
      subtitle: buildSubtitle(entry),
      actor: getActor(entry, names),
      metadata: {
        action_category: entry.action_category,
        resource_type: entry.resource_type,
        resource_id: entry.resource_id,
        // Only what the timeline shows: the full details stay in the audit log.
        details: Object.fromEntries(['updated_fields', 'old_role', 'new_role', 'teaches']
          .filter((key) => entry.details?.[key] !== undefined).map((key) => [key, entry.details[key]])),
      },
    }));

  return respond(context, 200, {
    employee: {
      id: employee.id,
      name: `${employee.first_name || ''} ${employee.last_name || ''}`.trim(),
    },
    items,
  });
}
