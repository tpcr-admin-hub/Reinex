/* eslint-env node */
import { respondWithTracking, respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeNullableId,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import {
  HMO_AUTHORIZATION_STATUSES,
  HMO_POST_COVERAGE_POLICIES,
  loadHmoAuthorizations,
  loadHmoTrackMap,
} from '../_shared/hmo.js';
import { coerceAgorot } from '../_shared/currency.js';
import { isRecordDateKey, localDateKey, todayKey } from '../_shared/local-time.js';
import { withUserMessage } from '../_shared/user-message.js';
import { loadBillingFacts, summarizeAuthorizationUsage } from '../_shared/billing-facts.js';
import { createActorClient } from '../_shared/history-actor.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { logMoneyAudit } from '../_shared/money-audit.js';
import { changedFieldNames } from '../_shared/tenant-audit.js';

const MAX_BODY_BYTES = 64 * 1024;
const AUDITED_COLUMNS = 'student_id, provider_track_id, authorization_reference, authorized_lessons, valid_from, expires_at, reminder_date, covered_customer_charge_amount, covered_insurer_claim_amount, post_coverage_policy, post_coverage_customer_charge_amount, status, notes';

/** Used and reserved lessons per authorization of the student, from the live charges (billing-facts.js). */
async function loadAuthorizationLessonCounts(supabase, orgId, studentId, authorizations) {
  if (authorizations.length === 0) return new Map();
  const { data: student, error } = await withOrgScope(supabase, 'students', orgId)
    .select('client_profile_id')
    .eq('id', studentId)
    .maybeSingle();
  if (error) throw error;
  if (!student?.client_profile_id) return new Map();
  const facts = await loadBillingFacts(supabase, orgId, { clientProfileId: student.client_profile_id });
  return summarizeAuthorizationUsage(facts, { authorizations });
}

function normalizeStatus(value) {
  const normalized = normalizeString(value).toLowerCase();
  return HMO_AUTHORIZATION_STATUSES.has(normalized) ? normalized : 'active';
}

function normalizeOptionalDate(value) {
  return normalizeString(value) || null;
}

function normalizePostCoveragePolicy(value) {
  const normalized = normalizeString(value).toLowerCase();
  return HMO_POST_COVERAGE_POLICIES.has(normalized) ? normalized : '';
}

/**
 * Whether lines are submitted to the fund against the authorization (not voided, not rejected).
 * Cancelling removes its coverage, so it would re-price lessons the fund was already billed for.
 */
async function hasActiveSubmissions(supabase, orgId, authorizationId) {
  const { data, error } = await withOrgScope(supabase, 'insurance_submissions', orgId)
    .select('id')
    .eq('hmo_authorization_id', authorizationId)
    .is('voided_at', null)
    .is('rejected_at', null)
    .limit(1);
  if (error) throw error;
  return (data || []).length > 0;
}

/**
 * Whether the submitted lines still fit the authorization after an edit: not fewer lessons than
 * were submitted, and every submitted lesson inside its dates. A line left outside loses its fund's
 * amount and charges the client in full, although the fund was already billed for it.
 */
async function submittedLinesFit(supabase, orgId, authorizationId, { authorizedLessons, validFrom, expiresAt }) {
  const { data, error } = await withOrgScope(supabase, 'insurance_submissions', orgId)
    .select('id, lesson_participants(lesson_instances(datetime_start))')
    .eq('hmo_authorization_id', authorizationId)
    .is('voided_at', null)
    .is('rejected_at', null);
  if (error) throw error;
  const days = (data || []).map((row) => localDateKey(row.lesson_participants.lesson_instances.datetime_start));
  return days.length <= authorizedLessons
    && days.every((day) => day >= validFrom && (!expiresAt || day <= expiresAt));
}

export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authClient = createSupabaseAdminClient(adminConfig);
  let authResult;
  try {
    authResult = await authClient.auth.getUser(authorization.token);
  } catch {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  // Writes carry the user to history_log (api/_shared/history-actor.js).
  const supabase = createActorClient(adminConfig, { userId, requestId: context.invocationId });
  const body = method === 'GET'
    ? {}
    : parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'hmo-authorizations' });
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId });
  }
  if (!role || !isAdminOrOffice(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'GET') {
    try {
      const studentId = normalizeString(req?.query?.student_id);
      const serviceId = normalizeString(req?.query?.service_id);
      const activeOnly = String(req?.query?.active_only || '').toLowerCase() === 'true';
      const authorizations = await loadHmoAuthorizations(supabase, {
        orgId,
        studentId,
        serviceId,
        activeOnly,
      });
      const authorizationLessonCounts = studentId
        ? await loadAuthorizationLessonCounts(supabase, orgId, studentId, authorizations)
        : new Map();
      return respond(context, 200, {
        authorizations: authorizations.map((authorization) => ({
          ...authorization,
          lesson_counts: authorizationLessonCounts.get(authorization.id) || null,
        })),
      });
    } catch (error) {
      context.log?.error?.('hmo-authorizations failed to load records', { message: error?.message, code: error?.code });
      return respondWithTracking(context, req, supabase, 500, { message: error?.code === '42P01' ? 'schema_upgrade_required' : 'failed_to_load_hmo_authorizations' }, { error, orgId, userId });
    }
  }

  // Who added, changed or cancelled it, under the student (90, "The audit log").
  const audit = (eventType, studentId, details) => logMoneyAudit(supabase, {
    orgId, userId, eventType, resourceType: 'student', resourceId: studentId, details,
  });

  try {
    if (method === 'POST' || method === 'PUT') {
      const studentId = normalizeNullableId(body?.student_id);
      const providerId = normalizeString(body?.provider_id);
      const providerTrackId = normalizeString(body?.provider_track_id);
      const status = normalizeStatus(body?.status);
      const authorizedLessons = Math.max(0, Math.round(Number(body?.authorized_lessons)));

      if (!studentId) {
        return respond(context, 400, { message: 'missing_student_id' });
      }
      if (!providerId) {
        return respond(context, 400, { message: 'missing_provider_id' });
      }
      if (!providerTrackId) {
        return respond(context, 400, { message: 'missing_provider_track_id' });
      }
      if (!Number.isFinite(Number(body?.authorized_lessons)) || authorizedLessons <= 0) {
        return respond(context, 400, { message: 'invalid_authorized_lessons' });
      }

      if (!await rowExistsInOrg(supabase, 'students', orgId, studentId)) {
        return respond(context, 404, { message: 'student_not_found' });
      }

      const trackMap = await loadHmoTrackMap(supabase, [providerTrackId], orgId);
      const providerTrack = trackMap.get(providerTrackId) || null;
      if (!providerTrack) {
        return respond(context, 404, { message: 'provider_track_not_found' });
      }
      if (providerTrack.provider_id !== providerId) {
        return respond(context, 409, { message: 'provider_track_provider_mismatch' });
      }
      if (!providerTrack.service_id) {
        return respond(context, 409, { message: 'provider_track_missing_service' });
      }

      // An amount left empty follows the track: its amount on each lesson's date
      // (hmo_track_price_history). An amount given is the authorization's own (migrations/0013).
      const ownAmount = (value) => (value == null || value === '' ? null : coerceAgorot(value));
      const coveredCustomerChargeAmount = ownAmount(body?.covered_customer_charge_amount);
      const coveredInsurerClaimAmount = ownAmount(body?.covered_insurer_claim_amount);
      // An authorization in use is one its fund pays for; an ended one keeps the amounts it had.
      if (status === 'active' && (coveredInsurerClaimAmount ?? providerTrack.default_insurer_claim_amount) === 0) {
        return respond(context, 400, withUserMessage({
          code: 'fund_pays_nothing',
          message: 'אי אפשר לשמור אישור שהקופה משלמת בו ₪0. יש להזין את הסכום שהקופה משלמת, באישור או במסלול.',
        }));
      }
      const postCoveragePolicy = normalizePostCoveragePolicy(body?.post_coverage_policy)
        || normalizePostCoveragePolicy(providerTrack.default_post_coverage_policy)
        || 'service_default';
      const postCoverageCustomerChargeAmount = ownAmount(body?.post_coverage_customer_charge_amount);

      // An amount is needed from one of the two: the authorization or the track today.
      if ((coveredCustomerChargeAmount ?? providerTrack.default_customer_charge_amount) == null
        || (coveredCustomerChargeAmount != null && coveredCustomerChargeAmount < 0)) {
        return respond(context, 400, { message: 'missing_covered_customer_charge_amount' });
      }
      if ((coveredInsurerClaimAmount ?? providerTrack.default_insurer_claim_amount) == null
        || (coveredInsurerClaimAmount != null && coveredInsurerClaimAmount < 0)) {
        return respond(context, 400, { message: 'missing_covered_insurer_claim_amount' });
      }
      if (postCoveragePolicy === 'explicit_customer_charge'
        && ((postCoverageCustomerChargeAmount ?? providerTrack.default_post_coverage_customer_charge_amount) == null
          || (postCoverageCustomerChargeAmount != null && postCoverageCustomerChargeAmount < 0))) {
        return respond(context, 400, { message: 'missing_post_coverage_customer_charge_amount' });
      }

      const authorizationId = method === 'PUT' ? normalizeString(body?.id) : '';
      if (method === 'PUT' && !authorizationId) {
        return respond(context, 400, { message: 'missing_authorization_id' });
      }

      const proposedWindow = {
        valid_from: normalizeOptionalDate(body?.valid_from),
        expires_at: normalizeOptionalDate(body?.expires_at),
      };
      // A start date is required: without one every earlier lesson of the student in the service,
      // paid privately before the authorization, would take its slots.
      if (!proposedWindow.valid_from) {
        return respond(context, 400, { message: 'missing_valid_from' });
      }
      const typedDates = [proposedWindow.valid_from, proposedWindow.expires_at, normalizeOptionalDate(body?.reminder_date)];
      if (typedDates.some((date) => date && !isRecordDateKey(date))) {
        return respond(context, 400, { message: 'invalid_date' });
      }
      if (proposedWindow.valid_from && proposedWindow.expires_at && proposedWindow.valid_from > proposedWindow.expires_at) {
        return respond(context, 400, { message: 'invalid_authorization_window' });
      }
      // A completed or expired authorization covers the lessons up to its end date, so it needs one
      // that is not ahead: otherwise it would go on covering lessons after the office ended it.
      if (['completed', 'expired'].includes(status) && !(proposedWindow.expires_at && proposedWindow.expires_at <= todayKey())) {
        return respond(context, 400, { message: 'ended_authorization_needs_past_end_date' });
      }
      if (method === 'PUT' && status === 'cancelled' && await hasActiveSubmissions(supabase, orgId, authorizationId)) {
        return respond(context, 409, { message: 'authorization_has_submissions' });
      }
      if (method === 'PUT' && !await submittedLinesFit(supabase, orgId, authorizationId, {
        authorizedLessons, validFrom: proposedWindow.valid_from, expiresAt: proposedWindow.expires_at,
      })) {
        return respond(context, 409, { message: 'submitted_lessons_outside_authorization' });
      }

      const payload = {
        student_id: studentId,
        service_id: providerTrack.service_id,
        provider_id: providerId,
        provider_track_id: providerTrackId,
        authorization_reference: normalizeString(body?.authorization_reference) || null,
        authorized_lessons: authorizedLessons,
        valid_from: proposedWindow.valid_from,
        expires_at: proposedWindow.expires_at,
        reminder_date: normalizeOptionalDate(body?.reminder_date),
        covered_customer_charge_amount: coveredCustomerChargeAmount,
        covered_insurer_claim_amount: coveredInsurerClaimAmount,
        post_coverage_policy: postCoveragePolicy,
        post_coverage_customer_charge_amount: postCoveragePolicy === 'explicit_customer_charge'
          ? postCoverageCustomerChargeAmount
          : null,
        status,
        notes: normalizeString(body?.notes) || null,
        metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        updated_at: new Date().toISOString(),
      };

      let savedId = '';
      let updatedFields = [];
      if (method === 'POST') {
        const { data, error } = await withOrgScope(supabase, 'hmo_authorizations', orgId)
          .insert(payload)
          .select('id')
          .single();
        if (error) {
          throw error;
        }
        savedId = data.id;
      } else {
        const { data: before, error: beforeError } = await withOrgScope(supabase, 'hmo_authorizations', orgId)
          .select(AUDITED_COLUMNS)
          .eq('id', authorizationId)
          .maybeSingle();
        if (beforeError) throw beforeError;
        updatedFields = changedFieldNames(before, Object.fromEntries(AUDITED_COLUMNS.split(', ').map((name) => [name, payload[name]])));
        const { data, error } = await withOrgScope(supabase, 'hmo_authorizations', orgId)
          .update(payload)
          .eq('id', authorizationId)
          .select('id')
          .maybeSingle();
        if (error) {
          throw error;
        }
        if (!data) {
          return respond(context, 404, { message: 'authorization_not_found' });
        }
        savedId = data.id;
      }
      if (method === 'POST' || updatedFields.length > 0) {
        await audit(method === 'POST' ? 'money.hmo_authorization_added' : 'money.hmo_authorization_changed', studentId, {
          authorization_id: savedId,
          status,
          authorized_lessons: authorizedLessons,
          valid_from: payload.valid_from,
          expires_at: payload.expires_at,
          ...(method === 'PUT' ? { updated_fields: updatedFields } : {}),
        });
      }

      const [authorizationRow] = await loadHmoAuthorizations(supabase, { orgId, authorizationIds: [savedId] });
      return respond(context, method === 'POST' ? 201 : 200, { authorization: authorizationRow });
    }

    if (method === 'DELETE') {
      const id = normalizeString(body?.id);
      if (!id) {
        return respond(context, 400, { message: 'missing_authorization_id' });
      }

      if (await hasActiveSubmissions(supabase, orgId, id)) {
        return respond(context, 409, { message: 'authorization_has_submissions' });
      }

      const { data, error } = await withOrgScope(supabase, 'hmo_authorizations', orgId)
        .update({
          status: 'cancelled',
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select('id, student_id')
        .maybeSingle();

      if (error) {
        throw error;
      }
      if (!data) {
        return respond(context, 404, { message: 'authorization_not_found' });
      }

      await audit('money.hmo_authorization_cancelled', data.student_id, { authorization_id: id });
      const [authorizationRow] = await loadHmoAuthorizations(supabase, { orgId, authorizationIds: [id] });
      return respond(context, 200, { authorization: authorizationRow, deleted: true });
    }
  } catch (error) {
    context.log?.error?.('hmo-authorizations failed to manage authorization', { message: error?.message, code: error?.code });
    // hmo_authorizations_active_no_overlap: two active authorizations of a student in a service never
    // share a day, also when two requests arrive together.
    if (error?.code === '23P01') {
      return respond(context, 409, { message: 'authorization_overlap_conflict' });
    }
    return respondWithTracking(context, req, supabase, 500, { message: error?.code === '42P01' ? 'schema_upgrade_required' : 'failed_to_save_hmo_authorization' }, { error, orgId, userId });
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}
