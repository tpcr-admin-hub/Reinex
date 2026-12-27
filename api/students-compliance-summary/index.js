/* eslint-env node */
import { todayKey } from '../_shared/local-time.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminOrOffice,
  UUID_PATTERN,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { selectInChunks } from '../_shared/query-chunks.js';

const PAGE_SIZE = 1000;

/** The expired documents of the given students, or of every student: read page by page. */
async function loadExpiredDocuments(supabase, orgId, today, studentIds) {
  const buildQuery = () => withOrgScope(supabase, 'Documents', orgId)
    .select('entity_id, expiration_date, resolved')
    .eq('entity_type', 'student')
    .lt('expiration_date', today)
    .order('id');
  if (studentIds) return selectInChunks(buildQuery, 'entity_id', studentIds, { pageSize: PAGE_SIZE });
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
    if (error) return { data: null, error };
    rows.push(...data);
    if (data.length < PAGE_SIZE) return { data: rows, error: null };
  }
}

/**
 * GET /api/students/compliance-summary
 * 
 * Returns a map of student_id -> { expiredDocuments: number }
 * Efficiently batches document queries to avoid N+1 problem
 * 
 * Query params:
 * - org_id (required)
 * - student_ids (optional, comma-separated UUIDs) - if omitted, returns for all students
 */
export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('students-compliance-summary missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('students-compliance-summary missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);

  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('students-compliance-summary failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  const body = parseRequestBody(null);
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  attachErrorTracking(context, req, supabase, {
    orgId,
    userId,
    metadata: { endpoint: 'students-compliance-summary' },
  });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('students-compliance-summary failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, {
      error: membershipError,
      metadata: { action: 'verify_membership' },
    });
  }

  // The counts cover every student of the org.
  if (!isAdminOrOffice(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  // Parse optional student_ids filter
  const studentIdsParam = normalizeString(req?.query?.student_ids || '');
  const studentIdsFilter = studentIdsParam
    ? studentIdsParam.split(',').map(id => id.trim()).filter((id) => UUID_PATTERN.test(id))
    : null;

  try {
    const { data: documents, error: documentsError } = await loadExpiredDocuments(supabase, orgId, todayKey(), studentIdsFilter);

    if (documentsError) {
      context.log?.error?.('students-compliance-summary failed to fetch documents', {
        message: documentsError.message,
        code: documentsError.code,
        details: documentsError.details,
        hint: documentsError.hint,
        orgId,
      });
      return respondTrackedError(context, req, supabase, {
        status: 500,
        message: 'failed_to_fetch_documents',
        orgId,
        userId,
        error: documentsError,
        metadata: { student_count: studentIdsFilter?.length || null },
      });
    }

    // Build summary map: student_id -> { expiredDocuments: count }
    const summary = {};

    // Process documents and count expired (excluding resolved)
    if (Array.isArray(documents)) {
      for (const doc of documents) {
        // Skip resolved documents
        if (doc.resolved === true) {
          continue;
        }

        const studentId = doc.entity_id;
        if (!summary[studentId]) {
          summary[studentId] = { expiredDocuments: 0 };
        }
        summary[studentId].expiredDocuments += 1;
      }
    }

    return respond(context, 200, summary);
  } catch (error) {
    context.log?.error?.('students-compliance-summary unexpected error', {
      message: error?.message,
      stack: error?.stack,
    });
    return respondTracked(context, 500, { message: 'internal_server_error' }, undefined, {
      error,
      metadata: {
        action: 'compliance_summary',
        student_count: studentIdsFilter?.length || null,
      },
    });
  }
}
