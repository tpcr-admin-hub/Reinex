/* eslint-env node */
/**
 * POST /api/system-admin-pseudonymize { org_id, student_id, reason, actor_confirmation }
 *
 * Seals a client's sensitive details (api/_shared/pii-sealing.js): the student row, the client
 * profile, the guardians no other client needs, and the client's forms, document details and other
 * records (SEALED_RECORDS), all in one transaction (seal_client_pii). A call
 * that fails changes nothing and can be sent again; so can a client whose sealing stopped halfway
 * before the transaction existed. The details are read back by api/system-admin-client-privacy.
 */
import { respondTrackedError, respondWithTracking } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureSystemAdmin,
  readEnv,
  respond,
  parseRequestBody,
  UUID_PATTERN,
  normalizeString,
} from '../_shared/org-bff.js';
import { fetchClientWallet } from '../_shared/student-billing.js';
import { withStatusToday } from '../_shared/client-status.js';
import { logAuditEvent } from '../_shared/audit-log.js';
import { hasPersonalIdentifiers, loadClientForSealing, readPiiKeys, recordsToSeal, rowsToSeal } from '../_shared/pii-sealing.js';

// The caller must type this phrase exactly to prevent accidental execution.
const CONFIRMATION_PHRASE = 'I confirm sealing this client';

export default async function systemAdminPseudonymize(context, req) {
  const method = String(req.method || '').toUpperCase();
  if (method !== 'POST') {
    return respond(context, 405, { message: 'method_not_allowed' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('system-admin-pseudonymize: missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer_token' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);

  let admin;
  try {
    admin = await ensureSystemAdmin(req, supabase, authorization, { context });
  } catch (error) {
    return respondWithTracking(context, req, supabase, error?.statusCode || 403, { message: error?.message || 'forbidden' }, { error });
  }

  // ── Input validation ──────────────────────────────────────────────────────
  const body = parseRequestBody(req);
  const { student_id, org_id, reason, actor_confirmation } = body;

  if (!UUID_PATTERN.test(student_id || '')) {
    return respond(context, 400, { message: 'invalid_student_id' });
  }
  if (!UUID_PATTERN.test(org_id || '')) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }
  if (!normalizeString(reason)) {
    return respond(context, 400, { message: 'reason_required' });
  }
  if (hasPersonalIdentifiers(reason)) {
    return respond(context, 400, { message: 'reason_has_personal_details' });
  }
  if (actor_confirmation !== CONFIRMATION_PHRASE) {
    return respond(context, 400, {
      message: 'confirmation_phrase_required',
      required: CONFIRMATION_PHRASE,
    });
  }

  // Nothing is sealed without a working key.
  let keys;
  try {
    keys = readPiiKeys(env);
  } catch (error) {
    return respondTrackedError(context, req, supabase, { status: 500, message: error.code, error, orgId: org_id, userId: admin.userId });
  }

  let client;
  let profile;
  try {
    client = await loadClientForSealing(supabase, org_id, student_id);
    if (client?.profile) [profile] = await withStatusToday(supabase, org_id, [client.profile]);
  } catch (error) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'database_error', error, orgId: org_id, userId: admin.userId });
  }
  if (!client) {
    return respond(context, 404, { message: 'student_not_found' });
  }
  if (!profile) {
    return respond(context, 409, { message: 'student_has_no_client_profile' });
  }

  // ── Eligibility gates ─────────────────────────────────────────────────────
  if (profile.legal_hold_at) {
    return respond(context, 409, { message: 'legal_hold_active' });
  }

  let rows;
  try {
    rows = [...rowsToSeal(keys, client), ...await recordsToSeal(supabase, org_id, keys, client)];
  } catch (error) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'database_error', error, orgId: org_id, userId: admin.userId });
  }
  if (rows.length === 0) {
    return respond(context, 409, { message: 'already_anonymized' });
  }

  // Inactive today, with no scheduled return: a temporary suspension is not a reason to seal.
  if (profile.is_active !== false || profile.status_next === 'active') {
    return respond(context, 409, {
      message: 'student_is_active',
      detail: 'Set the student inactive, with no return date, before sealing.',
    });
  }

  let snapshot;
  try {
    snapshot = await fetchClientWallet(supabase, { orgId: org_id, studentId: student_id });
  } catch (error) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'billing_check_failed', error, orgId: org_id, userId: admin.userId });
  }
  const balance = snapshot?.wallet?.balance ?? 0;
  if (balance !== 0) {
    return respond(context, 409, { message: 'outstanding_balance', balance });
  }

  const { error: sealError } = await supabase.rpc('seal_client_pii', {
    p_org_id: org_id,
    p_student_id: student_id,
    p_client_profile_id: profile.id,
    p_rows: rows,
  });
  if (sealError) {
    // Refused inside the transaction because something changed since the read; nothing was written.
    if (sealError.message === 'legal_hold_active' || sealError.message === 'seal_conflict') {
      return respond(context, 409, { message: sealError.message });
    }
    return respondTrackedError(context, req, supabase, { status: 500, message: 'sealing_failed', error: sealError, orgId: org_id, userId: admin.userId });
  }

  const guardians_anonymized = rows.filter((row) => row.table === 'guardians').map((row) => row.id);
  const guardians_skipped = client.guardians
    .filter((guardian) => guardian.shared)
    .map((guardian) => ({ guardian_id: guardian.id, reason: 'guardian_has_other_active_links' }));

  // Ids only: the name stays readable in client_profiles. A failed write is tracked by logAuditEvent.
  await logAuditEvent(supabase, {
    orgId: org_id,
    userId: admin.userId,
    userEmail: admin.email,
    userRole: 'system_admin',
    actionType: 'student.pseudonymized',
    actionCategory: 'admin_control',
    resourceType: 'student',
    resourceId: student_id,
    details: {
      client_profile_id: profile.id,
      reason: normalizeString(reason),
      key_id: keys.current.id,
      sealed_tables: [...new Set(rows.map((row) => row.table))],
      guardians_anonymized,
      guardians_skipped,
    },
  });

  return respond(context, 200, { student_id, status: 'anonymized', guardians_anonymized, guardians_skipped });
}
