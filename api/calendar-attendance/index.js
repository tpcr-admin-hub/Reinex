/* eslint-env node */
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  fetchLessonMutationState,
  parseExpectedVersion,
  resolveActorInstructorId,
  respondWithVersionConflict,
} from '../_shared/calendar-editing.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeNullableId,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import {
  loadWaivedParticipantIds,
  loadFinancePolicies,
} from '../_shared/employee-finance.js';
import { coerceAgorot, toShekel } from '../_shared/currency.js';
import { loadCountedLessons, resolveCountedLesson } from '../_shared/pay-calculation.js';
import { LESSON_PAY_BASES, loadRateHistoryRows } from '../_shared/rate-history.js';
import { changedFieldNames, logTenantAuditEvent, TENANT_AUDIT_RETENTION } from '../_shared/tenant-audit.js';
import { AUDIT_CATEGORIES, logAuditEvent } from '../_shared/audit-log.js';
import { withUserMessage } from '../_shared/user-message.js';
import { loadBillingFacts, loadLessonBillingWarnings, projectMarkCharge } from '../_shared/billing-facts.js';
import { mergeParticipantWorkflowMetadata } from '../_shared/calendar-workflow.js';
import {
  normalizeWorkflowDecision,
  resolveExplicitInstructorCompensationDecision,
} from '../_shared/calendar-workflow-decisions.js';
import { normalizeLessonInstanceStatus } from '../_shared/lesson-instance-status.js';
import { localDateKey, todayKey } from '../_shared/local-time.js';
import { loadServicePriceRows, servicePriceOnDate } from '../_shared/service-prices.js';
import { auditImpacts, buildAttendanceTransitionAuditChanges } from '../_shared/attendance-audit.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { findBlockingReportParticipantIds } from '../_shared/session-reports-guards.js';
import { instructorMarkRefusal, isMarkedByOffice, loadOfficeUserIds } from '../_shared/instructor-marks.js';
import { createActorClient } from '../_shared/history-actor.js';


const MAX_BODY_BYTES = 64 * 1024;

function deriveAggregateInstanceStatus(participants, fallbackStatus = 'scheduled') {
  const rows = Array.isArray(participants) ? participants : [];
  if (rows.length === 0) {
    return normalizeLessonInstanceStatus(fallbackStatus || 'scheduled') || 'scheduled';
  }

  if (rows.some((row) => row.participant_status === 'scheduled')) {
    return 'scheduled';
  }

  if (rows.some((row) => row.participant_status === 'attended')) {
    return 'completed';
  }

  const allResolved = rows.every((row) => (
    row.participant_status === 'attended'
      || row.participant_status === 'no_show'
      || row.participant_status === 'cancelled_student'
      || row.participant_status === 'cancelled_clinic'
  ));

  if (allResolved) {
    return 'cancelled';
  }

  return normalizeLessonInstanceStatus(fallbackStatus || 'scheduled') || 'scheduled';
}

/** Format an agorot integer as a display string for Hebrew impact messages (e.g. 18000 → "180.00"). */
function fmtILS(agorot) {
  return toShekel(coerceAgorot(agorot)).toFixed(2);
}

function getBillingPreviewBlockMessage(billingReason) {
  switch (billingReason) {
    case 'missing_service_price':
      return 'לשירות אין מחיר בתאריך השיעור, ולכן החיוב יהיה ₪0 עד שיוגדר מחיר.';
    case 'missing_client_profile_id':
      return 'לא ניתן לחשב חיוב כי למשתתף אין כרטיס לקוח מקושר.';
    case 'authorization_conflict':
      return 'לא ניתן לחשב חיוב כי קיימים שני אישורים חופפים לאותו שיעור.';
    case 'missing_post_coverage_amount':
      return 'לא ניתן לחשב חיוב אחרי ניצול הזכאות כי לא הוגדר מחיר המשך.';
    case 'missing_authorization_pricing':
      return 'לא ניתן לחשב חיוב כי לאישור ולמסלול שלו אין מחיר בתאריך השיעור.';
    case 'post_coverage_manual_block':
      return 'הזכאות נוצלה במלואה והוגדרה חסימה להחלטה ידנית.';
    default:
      return billingReason
        ? `לא ניתן לחשב את החיוב כרגע (${billingReason}).`
        : 'לא ניתן לחשב את החיוב כרגע.';
  }
}

/**
 * The workflow metadata a status save writes: only the instructor-pay choice a person made for an
 * absence (pay reads it). Billing and the HMO claim are computed live since stage 7 S6, so no
 * decision about them is stored. Null leaves the stored choice as it is.
 */
function buildParticipantWorkflowPatch(
  participantStatus,
  requestedInstructorCompensationDecision,
  userId,
  decidedAt,
  { keepsWaiver = false } = {},
) {
  const answered = resolveExplicitInstructorCompensationDecision(participantStatus, requestedInstructorCompensationDecision) !== 'unknown';
  // A re-save of a waived absence without the answer (for example of its note) keeps the stored one.
  if (keepsWaiver && !answered) return null;
  return {
    instructor_compensation: {
      decision: participantStatus === 'scheduled'
        ? 'unknown'
        : resolveExplicitInstructorCompensationDecision(participantStatus, requestedInstructorCompensationDecision),
      reason: participantStatus === 'scheduled' ? 'restored_to_scheduled' : participantStatus,
      decided_at: decidedAt,
      decided_by: userId,
    },
  };
}

/**
 * What marking a participant with this status needs, by the policies in force on the lesson's date
 * (`lessonDate`, an instant or a date key; today when the lesson is unknown).
 */
async function getAttendanceStatusRequirements(client, orgId, participantStatus, lessonDate = null) {
  const normalizedStatus = typeof participantStatus === 'string'
    ? participantStatus.trim().toLowerCase()
    : '';
  const policies = await loadFinancePolicies(client, orgId, { asOf: localDateKey(lessonDate) || todayKey() });
  const studentBillingApplies = Boolean(policies?.billingConsumptionPolicy?.[normalizedStatus]);
  const requiresInstructorCompensationDecision = studentBillingApplies
    && (normalizedStatus === 'no_show' || normalizedStatus === 'cancelled_student' || normalizedStatus === 'cancelled_clinic');

  return {
    participant_status: normalizedStatus,
    student_billing_applies: studentBillingApplies,
    requires_instructor_compensation_decision: requiresInstructorCompensationDecision,
    // What the earnings policy in force on the lesson's date says for this status: the absence form
    // shows it as the default choice ("לפי הגדרות השכר"). It is not stored; a person's change is.
    instructor_earnings_applies: Boolean(policies?.instructorEarningsPolicy?.[normalizedStatus]),
  };
}

const WAIVABLE_PARTICIPANT_STATUSES = new Set(['no_show', 'cancelled_student', 'cancelled_clinic']);

/**
 * The waiver a participant has after a save. Only an absence can be waived today: true sets it,
 * false clears it, a missing field keeps it, and a move to attended or scheduled clears it, so a
 * waiver the screen no longer shows can never free a lesson.
 */
function resolveWaiverAfterSave(currentWaivedAt, targetStatus, excuseField) {
  if (!WAIVABLE_PARTICIPANT_STATUSES.has(targetStatus)) return null;
  if (excuseField === true) return currentWaivedAt || new Date().toISOString();
  if (excuseField === false) return null;
  return currentWaivedAt || null;
}

function projectParticipantsForStatusChange(
  participants,
  participantId,
  targetStatus,
  requestedInstructorCompensationDecision,
  excuseField = undefined,
) {
  const resolvedParticipants = Array.isArray(participants) ? participants : [];
  const resolvedTargetStatus = String(targetStatus || '').trim().toLowerCase();
  return resolvedParticipants.map((row) => {
    if (row.id !== participantId) {
      return row;
    }
    const currentMetadata = row?.metadata && typeof row.metadata === 'object'
      ? row.metadata
      : {};
    const waivedAt = resolveWaiverAfterSave(row?.charge_waived_at || null, resolvedTargetStatus, excuseField);
    const workflowPatch = buildParticipantWorkflowPatch(
      resolvedTargetStatus,
      requestedInstructorCompensationDecision,
      null,
      null,
      { keepsWaiver: Boolean(row?.charge_waived_at && waivedAt) },
    );
    return {
      ...row,
      participant_status: resolvedTargetStatus,
      metadata: workflowPatch ? mergeParticipantWorkflowMetadata(currentMetadata, workflowPatch) : currentMetadata,
      charge_waived_at: waivedAt,
    };
  });
}

/**
 * POST /api/calendar/attendance
 * Body:
 *   - org_id (required)
 *   - instance_id (UUID, required)
 *   - participant_id (UUID, required)
 *   - attended (boolean, optional)
 *   - participant_status (string, optional)
 *
 * Supports attendance status updates
 */
export default async function (context, req) {
  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('calendar/attendance missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('calendar/attendance missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authClient = createSupabaseAdminClient(adminConfig);

  let authResult;
  try {
    authResult = await authClient.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('calendar/attendance failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  // Writes carry the user to history_log (api/_shared/history-actor.js).
  const supabase = createActorClient(adminConfig, { userId, requestId: context.invocationId });
  const body = parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'calendar/attendance' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }
  attachErrorTracking(context, req, supabase, { orgId, userId, metadata: { endpoint: 'calendar-attendance' } });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('calendar/attendance failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, { error: membershipError });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  // Admin, owner and office mark attendance on any lesson (the instructor or the office marks it,
  // business process S4.1, and the lesson dialog offers it to them); an instructor, on their own.
  const canManageAllLessons = isAdminOrOffice(role);

  return await handleMarkAttendance(context, body, { client: supabase, orgId }, userId, canManageAllLessons, {
    supabase,
    orgId,
    userEmail: authResult.data.user.email || null,
    role,
  });
}

async function handleUpdateReminder(context, body, dbContext, userId) {
  const { client, orgId } = dbContext;
  if (!body.instance_id) {
    return respond(context, 400, { message: 'missing_instance_id' });
  }
  if (!body.participant_id) {
    return respond(context, 400, { message: 'missing_participant_id' });
  }

  const expectedParticipantVersion = parseExpectedVersion(
    body.participant_version,
    body.participantVersion,
    body.version,
    body.expected_version,
    body.expectedVersion,
  );

  const { error: mutationStateError, result: mutationState } = await fetchLessonMutationState(client, orgId, {
    instanceId: body.instance_id,
    participantId: body.participant_id,
  });

  if (mutationStateError) {
    context.log?.error?.('calendar/attendance failed to load reminder mutation state', { message: mutationStateError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_attendance_state' }, undefined, { error: mutationStateError });
  }

  // The participant must be one of this lesson's: another lesson's id is not found.
  if (!mutationState.instance || !mutationState.participant
    || mutationState.participant.lesson_instance_id !== mutationState.instance.id) {
    return respond(context, 404, { message: 'attendance_target_not_found' });
  }


  if (expectedParticipantVersion !== null && mutationState.participant.version !== expectedParticipantVersion) {
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      expectedVersion: expectedParticipantVersion,
      currentVersion: mutationState.participant.version,
    });
  }

  const update = {};
  if (typeof body.reminder_sent === 'boolean') {
    update.reminder_sent = body.reminder_sent;
  }
  if (typeof body.reminder_seen === 'boolean') {
    update.reminder_seen = body.reminder_seen;
  }

  if (Object.keys(update).length === 0) {
    return respond(context, 400, { message: 'no_reminder_fields_to_update' });
  }

  let updateQuery = withOrgScope(client, 'lesson_participants', orgId)
    .update(update)
    .eq('id', body.participant_id)
    .eq('lesson_instance_id', body.instance_id);

  if (expectedParticipantVersion !== null) {
    const shouldFilterByVersion = !(
      mutationState.participant?.legacy_null_version
      && expectedParticipantVersion === 1
    );
    if (shouldFilterByVersion) {
      updateQuery = updateQuery.eq('version', expectedParticipantVersion);
    }
  }

  const { data: updatedRow, error } = await updateQuery.select('id, version').maybeSingle();

  if (error) {
    context.log?.error?.('calendar/attendance update-reminder failed', { message: error.message });
    return respondTracked(context, 500, { message: 'failed_to_update_reminder' }, undefined, { error });
  }

  if (!updatedRow) {
    const { error: refreshedError, result: refreshedState } = await fetchLessonMutationState(client, orgId, {
      participantId: body.participant_id,
      instanceId: body.instance_id,
    });
    if (refreshedError) {
      context.log?.error?.('calendar/attendance failed to refresh reminder state after conflict', { message: refreshedError.message });
      return respondTracked(context, 500, { message: 'failed_to_update_reminder' }, undefined, { error: refreshedError });
    }
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      expectedVersion: expectedParticipantVersion,
      currentVersion: refreshedState.participant?.version ?? null,
    });
  }

  try {
    await logTenantAuditEvent(client, {
      orgId,
      actorUserId: userId,
      eventType: 'calendar.lesson_participant.reminder_updated',
      retentionCategory: TENANT_AUDIT_RETENTION.DIAGNOSTIC,
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      details: {
        origin: 'api/calendar-attendance',
        updated_fields: Object.keys(update),
        lesson_instance_id: body.instance_id,
      },
    });
  } catch (auditError) {
    context.log?.warn?.('calendar/attendance failed to write tenant audit (reminder)', { message: auditError?.message, participantId: body.participant_id });
  }

  return respond(context, 200, { message: 'reminder_updated' });
}

async function buildRestorePreview(client, orgId, body) {
  return buildParticipantStatusPreview(client, orgId, body, {
    targetStatus: 'scheduled',
    requestedInstructorCompensationDecision: 'unknown',
  });
}

function readExcuseField(body) {
  if (Object.prototype.hasOwnProperty.call(body || {}, 'is_excused')) return body.is_excused === true ? true : (body.is_excused === false ? false : undefined);
  if (Object.prototype.hasOwnProperty.call(body || {}, 'isExcused')) return body.isExcused === true ? true : (body.isExcused === false ? false : undefined);
  return undefined;
}

/** A lesson the fund was billed for: the change is allowed, and the office is told to update the fund. */
async function submittedToFundImpact(client, orgId, participantId) {
  const { data, error } = await withOrgScope(client, 'insurance_submissions', orgId)
    .select('id, hmo_authorizations(hmo_providers(name))')
    .eq('lesson_participant_id', participantId)
    .is('voided_at', null)
    .is('rejected_at', null)
    .limit(1);
  if (error) throw error;
  if (!data?.length) return [];
  const fund = data[0].hmo_authorizations?.hmo_providers?.name || 'הקופה';
  return [{ type: 'submitted_to_fund', message: `השיעור כבר הוגש ל${fund}. אחרי השינוי יש לעדכן את הקופה.` }];
}

async function buildParticipantStatusPreview(client, orgId, body, {
  targetStatus,
  requestedInstructorCompensationDecision = 'unknown',
} = {}) {
  const { error: mutationStateError, result: mutationState } = await fetchLessonMutationState(client, orgId, {
    instanceId: body.instance_id,
    participantId: body.participant_id,
  });

  if (mutationStateError) {
    throw mutationStateError;
  }

  const instance = mutationState.instance;
  const participant = mutationState.participant;
  if (!instance || !participant) {
    return null;
  }

  const resolvedTargetStatus = String(targetStatus || '').trim().toLowerCase();
  if (!resolvedTargetStatus) {
    return null;
  }

  const [{ data: instanceDetail, error: instanceDetailError }, { data: allParticipants, error: participantsError }] = await Promise.all([
    withOrgScope(client, 'lesson_instances', orgId)
      .select('id, instructor_employee_id, service_id, duration_minutes, status, datetime_start')
      .eq('id', body.instance_id)
      .maybeSingle(),
    withOrgScope(client, 'lesson_participants', orgId)
      .select('id, student_id, client_profile_id, participant_status, lesson_instance_id, metadata, charge_waived_at')
      .eq('lesson_instance_id', body.instance_id),
  ]);

  if (instanceDetailError) throw instanceDetailError;
  if (participantsError) throw participantsError;
  if (!instanceDetail) return null;

  const currentParticipants = allParticipants || [];
  const waivedParticipantIds = await loadWaivedParticipantIds(
    client,
    orgId,
    currentParticipants.map((row) => row.id).filter(Boolean),
  );
  const projectedParticipants = projectParticipantsForStatusChange(
    currentParticipants,
    body.participant_id,
    resolvedTargetStatus,
    requestedInstructorCompensationDecision,
    readExcuseField(body),
  );

  const projectedInstanceStatus = deriveAggregateInstanceStatus(projectedParticipants, instance.status);

  const targetParticipantBefore = currentParticipants.find((row) => row.id === body.participant_id) || participant;
  const targetParticipantAfter = projectedParticipants.find((row) => row.id === body.participant_id) || targetParticipantBefore;
  const normalizedParticipantStudentId = normalizeNullableId(participant?.student_id);
  const normalizedParticipantClientProfileId = normalizeNullableId(participant?.client_profile_id);

  const lessonDateKey = localDateKey(instanceDetail.datetime_start || Date.now());
  const policiesPromise = loadFinancePolicies(client, orgId, { asOf: lessonDateKey });
  const [{ data: employeeRow, error: employeeError }, { data: studentRow, error: studentError }, { data: clientProfileRow, error: clientProfileError }, { data: serviceRow, error: serviceError }, { data: rateRows, error: rateRowsError }, policies] = await Promise.all([
    withOrgScope(client, 'Employees', orgId)
      .select('id, first_name, middle_name, last_name')
      .eq('id', instanceDetail.instructor_employee_id)
      .maybeSingle(),
    normalizedParticipantStudentId
      ? withOrgScope(client, 'students', orgId)
        .select('id, client_profile_id, client_profile:client_profiles(first_name, middle_name, last_name)')
        .eq('id', normalizedParticipantStudentId)
        .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    normalizedParticipantClientProfileId
      ? withOrgScope(client, 'client_profiles', orgId)
        .select('id, first_name, middle_name, last_name')
        .eq('id', normalizedParticipantClientProfileId)
        .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    // The service with its price on the lesson's date (service-prices.js).
    withOrgScope(client, 'Services', orgId)
      .select('id, name, payment_model')
      .eq('id', instanceDetail.service_id)
      .maybeSingle()
      .then(async (result) => (result.error || !result.data
        ? result
        : {
          ...result,
          data: {
            ...result.data,
            default_customer_charge_amount: servicePriceOnDate(await loadServicePriceRows(client, orgId), result.data.id, lessonDateKey),
          },
        })),
    loadRateHistoryRows(client, orgId, {
      employeeIds: [instanceDetail.instructor_employee_id],
      payBases: [...LESSON_PAY_BASES],
    }).then((rows) => ({ data: rows, error: null }), (error) => ({ data: [], error })),
    policiesPromise,
  ]);

  if (employeeError && employeeError.code !== 'PGRST116') throw employeeError;
  if (studentError && studentError.code !== 'PGRST116') throw studentError;
  if (clientProfileError && clientProfileError.code !== 'PGRST116') throw clientProfileError;
  if (serviceError && serviceError.code !== 'PGRST116') throw serviceError;
  if (rateRowsError) throw rateRowsError;
  // Instructor pay and lesson hours before and after the change, by the same rules every pay
  // screen uses. A lesson that ended with unmarked participants already counts as attended.
  const now = new Date();
  const payOf = (participants, waived) => resolveCountedLesson({
    instance: instanceDetail,
    participants,
    policies,
    waivedParticipantIds: waived,
    rateRows,
    servicePaymentModel: serviceRow?.payment_model,
    now,
  });
  // The pay after the change reads the waiver the change leaves (set, kept or removed), as the save will.
  const projectedWaivedParticipantIds = new Set(projectedParticipants
    .filter((row) => row?.charge_waived_at)
    .map((row) => String(row.id))
    .filter(Boolean));
  const currentPay = payOf(currentParticipants, waivedParticipantIds);
  const projectedPay = payOf(projectedParticipants, projectedWaivedParticipantIds);
  const currentShouldInstructorEarn = currentPay.counted;
  const projectedShouldInstructorEarn = projectedPay.counted;
  const lessonEarningAmount = coerceAgorot(currentPay.payout_amount);
  const inferredLessonEarningAmount = coerceAgorot(projectedPay.payout_amount);

  const dayLessons = lessonDateKey
    ? await loadCountedLessons(client, orgId, {
      employeeId: instanceDetail.instructor_employee_id,
      startDate: lessonDateKey,
      endDate: lessonDateKey,
      policies,
      rateRows,
      now,
    })
    : [];
  const otherLessonMinutes = dayLessons
    .filter((lesson) => lesson.lesson_instance_id !== instanceDetail.id)
    .reduce((sum, lesson) => sum + lesson.duration_minutes, 0);
  const currentLessonMinutes = otherLessonMinutes + (currentPay.counted ? currentPay.duration_minutes : 0);
  const projectedLessonMinutes = otherLessonMinutes + (projectedPay.counted ? projectedPay.duration_minutes : 0);

  // The client's charge for this lesson now and after the change, by the live engine the wallet uses.
  const chargeClientProfileId = normalizedParticipantClientProfileId || normalizeNullableId(studentRow?.client_profile_id);
  const chargeFacts = chargeClientProfileId
    ? await loadBillingFacts(client, orgId, { clientProfileId: chargeClientProfileId })
    : null;
  const liveCharge = chargeFacts
    ? projectMarkCharge(
      chargeFacts,
      participant.id,
      {
        participantStatus: resolvedTargetStatus,
        chargeWaivedAt: targetParticipantAfter?.charge_waived_at || null,
        instanceStatus: projectedInstanceStatus,
      },
      { now },
    )
    : { before: null, after: null, quota: null };
  const currentChargeAmount = liveCharge.before?.counted ? coerceAgorot(liveCharge.before.amount) : 0;
  const projectedCharge = liveCharge.after;
  const projectedChargeAmount = projectedCharge?.counted ? coerceAgorot(projectedCharge.amount) : 0;
  const projectedAuthorization = projectedCharge?.hmo_authorization_id
    ? (chargeFacts?.authorizations || []).find((row) => row.id === projectedCharge.hmo_authorization_id) || null
    : null;
  // A covered lesson that takes a slot: the client pays the co-payment and the fund is claimed.
  const projectedHasHmoSplit = Boolean(projectedCharge?.counted && projectedCharge.hmo_claimable);
  const projectedIsPostCoverage = Boolean(projectedCharge?.counted && projectedCharge.coverage_status === 'post_coverage');
  const projectedPostCoveragePolicy = projectedIsPostCoverage
    ? (projectedAuthorization?.post_coverage_policy || projectedAuthorization?.track_post_coverage_policy || null)
    : null;
  let projectedBlockReason = null;
  if (!chargeClientProfileId) projectedBlockReason = 'missing_client_profile_id';
  else if (projectedCharge?.blocked) projectedBlockReason = projectedCharge.blocked;
  else if (projectedCharge?.missing_price) projectedBlockReason = 'missing_service_price';

  const instructorName = [employeeRow?.first_name, employeeRow?.middle_name, employeeRow?.last_name].filter(Boolean).join(' ').trim() || 'המדריך';
  const resolvedProfile = studentRow?.client_profile || clientProfileRow || null;
  const studentName = [
    resolvedProfile?.first_name,
    resolvedProfile?.middle_name,
    resolvedProfile?.last_name,
  ].filter(Boolean).join(' ').trim() || 'הלקוח/ה';
  const participantEntityLabel = normalizedParticipantStudentId ? 'התלמיד/ה' : 'הלקוח/ה';
  const monthLabel = lessonDateKey
    ? new Date(`${lessonDateKey}T00:00:00`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' })
    : '';

  const impacts = [];
  if (targetParticipantBefore.participant_status !== resolvedTargetStatus) {
    impacts.push({
      type: 'participant_status',
      message: `סטטוס ${participantEntityLabel} ישתנה מ-${targetParticipantBefore.participant_status} ל-${resolvedTargetStatus}.`,
    });
  }
  if (requestedInstructorCompensationDecision === 'compensated' || requestedInstructorCompensationDecision === 'not_compensated') {
    impacts.push({
      type: 'instructor_compensation_decision',
      decision: requestedInstructorCompensationDecision,
      message: requestedInstructorCompensationDecision === 'compensated'
        ? `הפעולה תשמור שהמדריך יקבל פיצוי עבור ${studentName}.`
        : `הפעולה תשמור שהמדריך לא יקבל פיצוי עבור ${studentName}.`,
    });
  }
  if (projectedInstanceStatus !== instance.status) {
    impacts.push({
      type: 'lesson_status',
      message: `סטטוס השיעור ישתנה מ-${instance.status} ל-${projectedInstanceStatus}.`,
    });
  }
  if (currentChargeAmount > 0 && projectedChargeAmount <= 0) {
    impacts.push({
      type: 'billing_reversal',
      amount: currentChargeAmount,
      message: `₪${fmtILS(currentChargeAmount)} יוחזרו ליתרה של ${studentName}.`,
    });
  } else if (currentChargeAmount <= 0 && projectedChargeAmount > 0) {
    impacts.push({
      type: 'billing_charge',
      amount: projectedChargeAmount,
      message: `₪${fmtILS(projectedChargeAmount)} יחויבו ליתרה של ${studentName}.`,
    });
  } else if (currentChargeAmount > 0 && projectedChargeAmount > 0 && currentChargeAmount !== projectedChargeAmount) {
    impacts.push({
      type: 'billing_update',
      amount_before: currentChargeAmount,
      amount_after: projectedChargeAmount,
      message: `החיוב של ${studentName} יעודכן מ-₪${fmtILS(currentChargeAmount)} ל-₪${fmtILS(projectedChargeAmount)}.`,
    });
  }
  if (projectedHasHmoSplit) {
    const providerName = projectedAuthorization?.hmo_provider_name || null;
    impacts.push({
      type: 'hmo_split_detail',
      hmo_authorization_id: projectedCharge.hmo_authorization_id,
      hmo_provider_id: projectedAuthorization?.provider_id || null,
      hmo_provider_name: providerName,
      hmo_provider_track_id: projectedAuthorization?.provider_track_id || null,
      hmo_student_copay_amount: projectedChargeAmount,
      hmo_insurer_claim_amount: coerceAgorot(projectedCharge.hmo_claim_amount),
      message: `פיצול גורם מממן: לקוח/ה ₪${fmtILS(projectedChargeAmount)}, תביעה לגורם מממן ₪${fmtILS(projectedCharge.hmo_claim_amount)} (${providerName || 'גורם מממן'}).`,
    });
  }
  if (projectedIsPostCoverage && !projectedCharge.blocked) {
    impacts.push({
      type: 'post_coverage_charge',
      post_coverage_policy: projectedPostCoveragePolicy,
      amount: projectedChargeAmount,
      message: projectedPostCoveragePolicy === 'explicit_customer_charge'
        ? `הזכאות נוצלה במלואה, ולכן השיעור יחויב במחיר המשך מפורש של ₪${fmtILS(projectedChargeAmount)}.`
        : `הזכאות נוצלה במלואה, ולכן השיעור יחויב במחיר השירות הרגיל של ₪${fmtILS(projectedChargeAmount)}.`,
    });
  }
  if (projectedBlockReason) {
    impacts.push({
      type: 'billing_blocked',
      billing_reason: projectedBlockReason,
      message: getBillingPreviewBlockMessage(projectedBlockReason),
    });
  }
  if (currentShouldInstructorEarn && !projectedShouldInstructorEarn && lessonEarningAmount !== 0) {
    impacts.push({
      type: 'instructor_earning_reversal',
      amount: lessonEarningAmount,
      message: `₪${fmtILS(lessonEarningAmount)} יוסרו מהשכר של ${instructorName} עבור ${monthLabel}.`,
    });
  } else if (!currentShouldInstructorEarn && projectedShouldInstructorEarn && inferredLessonEarningAmount !== 0) {
    impacts.push({
      type: 'instructor_earning_add',
      amount: inferredLessonEarningAmount,
      message: `₪${fmtILS(inferredLessonEarningAmount)} יתווספו לשכר של ${instructorName} עבור ${monthLabel}.`,
    });
  } else if (currentShouldInstructorEarn && projectedShouldInstructorEarn && lessonEarningAmount !== inferredLessonEarningAmount) {
    impacts.push({
      type: 'instructor_earning_update',
      amount_before: lessonEarningAmount,
      amount_after: inferredLessonEarningAmount,
      message: `שכר השיעור של ${instructorName} עבור ${monthLabel} יעודכן מ-₪${fmtILS(lessonEarningAmount)} ל-₪${fmtILS(inferredLessonEarningAmount)}.`,
    });
  }
  if (currentLessonMinutes !== projectedLessonMinutes) {
    impacts.push({
      type: 'instructor_attendance_update',
      message: `שעות המפגשים של ${instructorName} בתאריך ${lessonDateKey} ישתנו מ-${currentLessonMinutes} ל-${projectedLessonMinutes} דקות.`,
    });
  }

  return {
    participant_id: participant.id,
    participant_status_before: participant.participant_status,
    participant_status_after: resolvedTargetStatus,
    lesson_instance_id: instance.id,
    lesson_status_before: instance.status,
    lesson_status_after: projectedInstanceStatus,
    impacts,
    // What the lesson comes to after the mark, also when nothing changes: a lesson that ended unmarked
    // already counts as attended, and the office still has to see the amounts it confirms.
    outcome: {
      charge: {
        before: currentChargeAmount,
        after: projectedChargeAmount,
        blocked: projectedBlockReason,
        already_counted: Boolean(liveCharge.before?.unmarked) && resolvedTargetStatus === 'attended',
      },
      pay: { before: lessonEarningAmount, after: inferredLessonEarningAmount, missing_rate: projectedPay.missing_rate },
      fund: projectedHasHmoSplit
        ? { name: projectedAuthorization?.hmo_provider_name || null, claim: coerceAgorot(projectedCharge.hmo_claim_amount) }
        : null,
      quota: liveCharge.quota,
    },
    projected: {
      billing_amount_before: currentChargeAmount,
      billing_amount_after: projectedChargeAmount,
      billing_amount_reversed: currentChargeAmount > 0 && projectedChargeAmount <= 0 ? currentChargeAmount : 0,
      billing_amount_added: currentChargeAmount <= 0 && projectedChargeAmount > 0 ? projectedChargeAmount : 0,
      hmo_split_applied: projectedHasHmoSplit,
      coverage_status: projectedCharge?.coverage_status || null,
      coverage_reason: projectedBlockReason,
      hmo_authorization_id: projectedHasHmoSplit ? projectedCharge.hmo_authorization_id : null,
      hmo_provider_id: projectedHasHmoSplit ? (projectedAuthorization?.provider_id || null) : null,
      hmo_provider_name: projectedHasHmoSplit ? (projectedAuthorization?.hmo_provider_name || null) : null,
      hmo_provider_track_id: projectedHasHmoSplit ? (projectedAuthorization?.provider_track_id || null) : null,
      hmo_student_copay_amount: projectedHasHmoSplit ? projectedChargeAmount : 0,
      hmo_insurer_claim_amount: projectedHasHmoSplit ? coerceAgorot(projectedCharge.hmo_claim_amount) : 0,
      post_coverage_policy: projectedPostCoveragePolicy,
      post_coverage_customer_charge_amount: projectedIsPostCoverage ? projectedChargeAmount : 0,
      instructor_earning_before: lessonEarningAmount,
      instructor_earning_after: projectedShouldInstructorEarn ? inferredLessonEarningAmount : 0,
      instructor_earning_removed: currentShouldInstructorEarn && !projectedShouldInstructorEarn && lessonEarningAmount !== 0 ? lessonEarningAmount : 0,
      instructor_earning_added: !currentShouldInstructorEarn && projectedShouldInstructorEarn && inferredLessonEarningAmount !== 0 ? inferredLessonEarningAmount : 0,
      instructor_attendance_worked_minutes_before: currentLessonMinutes > 0 ? currentLessonMinutes : null,
      instructor_attendance_worked_minutes: projectedLessonMinutes > 0 ? projectedLessonMinutes : null,
      instructor_missing_rate: projectedPay.missing_rate,
      instructor_compensation_decision: requestedInstructorCompensationDecision === 'unknown' ? null : requestedInstructorCompensationDecision,
    },
  };
}

const FINANCE_ACTIONS = new Set(['status-requirements', 'preview-restore-to-scheduled', 'preview-participant-status-change']);

async function handleMarkAttendance(context, body, dbContext, userId, canManageAllLessons, auditContext = {}) {
  const { client, orgId } = dbContext;
  if (body.action === 'update-reminder') {
    // Reminders and arrival confirmations are the office's contact with the family.
    if (!canManageAllLessons) return respond(context, 403, { message: 'forbidden' });
    return handleUpdateReminder(context, body, dbContext, userId);
  }
  // What a status needs, and what it changes, is about charges and pay.
  if (!canManageAllLessons && FINANCE_ACTIONS.has(body.action)) {
    return respond(context, 403, { message: 'forbidden' });
  }
  if (body.action === 'status-requirements') {
    const requestedStatus = typeof body.participant_status === 'string'
      ? body.participant_status.trim().toLowerCase()
      : '';
    if (!requestedStatus) {
      return respond(context, 400, { message: 'missing_participant_status' });
    }
    try {
      // The policies on the lesson's date, when the request names the lesson.
      let lessonDate = null;
      const requirementsInstanceId = typeof body.instance_id === 'string' ? body.instance_id.trim() : '';
      if (requirementsInstanceId) {
        const { data: requirementsInstance, error: requirementsInstanceError } = await withOrgScope(client, 'lesson_instances', orgId)
          .select('datetime_start')
          .eq('id', requirementsInstanceId)
          .maybeSingle();
        if (requirementsInstanceError) throw requirementsInstanceError;
        lessonDate = requirementsInstance?.datetime_start || null;
      }
      const requirements = await getAttendanceStatusRequirements(client, orgId, requestedStatus, lessonDate);
      return respond(context, 200, requirements);
    } catch (error) {
      context.log?.error?.('calendar/attendance failed to load status requirements', {
        message: error?.message,
        participantStatus: requestedStatus,
      });
      return respondTracked(context, 500, { message: 'failed_to_load_status_requirements' }, undefined, { error });
    }
  }
  const isRestorePreviewAction = body.action === 'preview-restore-to-scheduled';
  const isStatusChangePreviewAction = body.action === 'preview-participant-status-change';

  // Validate required fields
  if (!body.instance_id) {
    return respond(context, 400, { message: 'missing_instance_id' });
  }
  if (!body.participant_id) {
    return respond(context, 400, { message: 'missing_participant_id' });
  }

  const hasAttendedFlag = typeof body.attended === 'boolean';
  const requestedParticipantStatus = typeof body.participant_status === 'string'
    ? body.participant_status.trim().toLowerCase()
    : '';
  const hasParticipantStatus = Boolean(requestedParticipantStatus);
  const expectedParticipantVersion = parseExpectedVersion(
    body.participant_version,
    body.participantVersion,
    body.version,
    body.expected_version,
    body.expectedVersion,
  );

  if (!isRestorePreviewAction && !isStatusChangePreviewAction && !hasAttendedFlag && !hasParticipantStatus) {
    return respond(context, 400, {
      message: 'missing_update_payload_expected_attended_or_participant_status',
    });
  }

  // Fetch instance to verify permissions
  const { error: mutationStateError, result: mutationState } = await fetchLessonMutationState(client, orgId, {
    instanceId: body.instance_id,
    participantId: body.participant_id,
  });

  if (mutationStateError) {
    context.log?.error?.('calendar/attendance failed to load mutation state', { message: mutationStateError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_attendance_state' }, undefined, { error: mutationStateError });
  }

  const instance = mutationState.instance;
  const participant = mutationState.participant;

  // The participant must be one of this lesson's: a preview or a save never reads another lesson's.
  if (!instance || !participant || participant.lesson_instance_id !== instance.id) {
    return respond(context, 404, { message: 'instance_not_found' });
  }


  // Only the participant's version is checked: marking another participant raises the lesson's version
  // and does not touch this one.
  if (expectedParticipantVersion !== null && participant.version !== expectedParticipantVersion) {
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      expectedVersion: expectedParticipantVersion,
      currentVersion: participant.version,
    });
  }

  // An instructor marks attendance on their own lessons only
  if (!canManageAllLessons) {
    const { instructorId, error: instructorError } = await resolveActorInstructorId(client, orgId, userId);
    if (instructorError) {
      context.log?.error?.('calendar/attendance failed to resolve actor instructor', { message: instructorError.message, userId });
      return respondTracked(context, 500, { message: 'failed_to_resolve_actor_instructor' }, undefined, { error: instructorError });
    }

    if (!instructorId || instructorId !== instance.instructor_employee_id) {
      return respond(context, 403, { message: 'forbidden_can_only_mark_attendance_for_your_own_lessons' });
    }

    let officeUserIds;
    try {
      officeUserIds = await loadOfficeUserIds(client, orgId);
    } catch (officeError) {
      context.log?.error?.('calendar/attendance failed to load the office accounts', { message: officeError?.message });
      return respondTracked(context, 500, { message: 'failed_to_load_attendance_state' }, undefined, { error: officeError });
    }

    const refusal = instructorMarkRefusal({
      markedByOffice: isMarkedByOffice(participant, officeUserIds),
      requestedStatus: hasAttendedFlag ? (body.attended ? 'attended' : 'no_show') : requestedParticipantStatus,
      participant,
      sendsDecision: readExcuseField(body) !== undefined
        || body.instructor_compensation_decision !== undefined
        || body.instructorCompensationDecision !== undefined,
    });
    if (refusal) return respond(context, 403, withUserMessage(refusal));
  }

  // Who came is known only once the lesson starts; a cancellation can be marked ahead.
  const requestedMark = isStatusChangePreviewAction
    ? String(body.target_participant_status || '').trim().toLowerCase()
    : (hasAttendedFlag ? (body.attended ? 'attended' : 'no_show') : requestedParticipantStatus);
  if (!isRestorePreviewAction
    && ['attended', 'no_show'].includes(requestedMark)
    && participant.participant_status !== requestedMark
    && new Date(instance.datetime_start).getTime() > Date.now()) {
    return respond(context, 409, withUserMessage({ message: 'אפשר לסמן מי הגיע רק משעת תחילת השיעור.', code: 'mark_before_lesson_start' }));
  }

  if (isRestorePreviewAction) {
    try {
      const preview = await buildRestorePreview(client, orgId, body);
      if (!preview) {
        return respond(context, 404, { message: 'instance_not_found' });
      }
      return respond(context, 200, preview);
    } catch (error) {
      context.log?.error?.('calendar/attendance failed to build restore preview', {
        message: error?.message,
        instanceId: body.instance_id,
        participantId: body.participant_id,
      });
      return respondTracked(context, 500, { message: 'failed_to_build_restore_preview' }, undefined, {
        error,
        metadata: { instance_id: body.instance_id, participant_id: body.participant_id },
      });
    }
  }

  if (isStatusChangePreviewAction) {
    const previewTargetStatus = typeof body.target_participant_status === 'string'
      ? body.target_participant_status.trim().toLowerCase()
      : '';
    const requestedDecision = normalizeWorkflowDecision(
      body.instructor_compensation_decision ?? body.instructorCompensationDecision,
      'unknown',
    );
    if (!previewTargetStatus) {
      return respond(context, 400, { message: 'missing_target_participant_status' });
    }
    try {
      const preview = await buildParticipantStatusPreview(client, orgId, body, {
        targetStatus: previewTargetStatus,
        requestedInstructorCompensationDecision: requestedDecision,
      });
      if (!preview) {
        return respond(context, 404, { message: 'instance_not_found' });
      }
      if (canManageAllLessons && previewTargetStatus !== 'attended') {
        preview.impacts = [...await submittedToFundImpact(client, orgId, body.participant_id), ...(preview.impacts || [])];
      }
      return respond(context, 200, preview);
    } catch (error) {
      context.log?.error?.('calendar/attendance failed to build participant status preview', {
        message: error?.message,
        instanceId: body.instance_id,
        participantId: body.participant_id,
        targetStatus: previewTargetStatus,
      });
      return respondTracked(context, 500, { message: 'failed_to_build_status_change_preview' }, undefined, {
        error,
        metadata: { instance_id: body.instance_id, participant_id: body.participant_id, target_status: previewTargetStatus },
      });
    }
  }

  // The waiver ("ביטול גבייה") is one fact on the participant (charge_waived_*, migration 0012).
  // true sets it, false clears it, and a request without the field leaves it as it is.
  const excuseField = readExcuseField(body);
  const allowedParticipantStatuses = new Set(['scheduled', 'attended', 'no_show', 'cancelled_student', 'cancelled_clinic']);
  const participantStatus = hasAttendedFlag
    ? (body.attended ? 'attended' : 'no_show')
    : requestedParticipantStatus;

  if (!allowedParticipantStatuses.has(participantStatus)) {
    return respond(context, 400, { message: 'invalid_participant_status' });
  }

  if (excuseField === true && !WAIVABLE_PARTICIPANT_STATUSES.has(participantStatus)) {
    return respond(context, 400, {
      message: 'invalid_grace_excuse_status',
      code: 'invalid_grace_excuse_status',
    });
  }

  // E1 (session-reports LOCKED policy): block late no_show/cancelled_* transitions
  // while a non-legacy report exists for this participant. See
  // docs/plans/session-reports/session-reports.md.
  if (
    ['no_show', 'cancelled_student', 'cancelled_clinic'].includes(participantStatus)
    && participant.participant_status !== participantStatus
  ) {
    let blockingReportIds;
    try {
      blockingReportIds = await findBlockingReportParticipantIds(client, orgId, [body.participant_id]);
    } catch (guardError) {
      context.log?.error?.('calendar/attendance failed to check session-report guard', { message: guardError?.message });
      return respondTracked(context, 500, { message: 'failed_to_check_session_reports' }, undefined, { error: guardError });
    }
    if (blockingReportIds.length) {
      return respond(context, 409, {
        message: 'report_has_documentation',
        documented_participant_ids: blockingReportIds,
      });
    }
  }

  const requestedInstructorCompensationDecision = normalizeWorkflowDecision(
    body.instructor_compensation_decision ?? body.instructorCompensationDecision,
    'unknown',
  );
  const waiverAfterSave = resolveWaiverAfterSave(participant.charge_waived_at || null, participantStatus, excuseField);

  let transitionAuditPreview = null;
  if (participantStatus === 'scheduled' || participant.participant_status !== participantStatus) {
    try {
      transitionAuditPreview = participantStatus === 'scheduled'
        ? await buildRestorePreview(client, orgId, body)
        : await buildParticipantStatusPreview(client, orgId, body, {
          targetStatus: participantStatus,
          requestedInstructorCompensationDecision,
        });
    } catch (previewError) {
      context.log?.warn?.('calendar/attendance failed to capture status transition preview for audit', {
        message: previewError?.message,
        instanceId: body.instance_id,
        participantId: body.participant_id,
        targetStatus: participantStatus,
      });
    }
  }

  const evaluatedAt = new Date().toISOString();
  const workflowPatch = buildParticipantWorkflowPatch(
    participantStatus,
    requestedInstructorCompensationDecision,
    userId,
    evaluatedAt,
    { keepsWaiver: Boolean(participant.charge_waived_at && waiverAfterSave) },
  );
  let waiver = 'keep';
  if (!waiverAfterSave) waiver = 'clear';
  else if (excuseField === true) waiver = 'set';

  let marked;
  try {
    const policies = await loadFinancePolicies(client, orgId, { asOf: localDateKey(instance.datetime_start) || todayKey() });
    const { data, error } = await client.rpc('mark_lesson_attendance', {
      p_org_id: orgId,
      p_instance_id: body.instance_id,
      p_participant_id: body.participant_id,
      p_participant_status: participantStatus,
      p_expected_version: expectedParticipantVersion,
      p_waiver: waiver,
      p_waiver_reason: typeof (body.reason ?? body.grace_reason) === 'string' ? (body.reason ?? body.grace_reason).trim() : '',
      p_compensation: workflowPatch?.instructor_compensation || null,
      p_notes: typeof body.notes === 'string' ? body.notes.trim() : null,
      p_snapshot: {
        evaluated_at: evaluatedAt,
        participant_status: participantStatus,
        billing_consumption_policy: policies.billingConsumptionPolicy,
        instructor_earnings_policy: policies.instructorEarningsPolicy,
        instructor_compensation_decision:
          requestedInstructorCompensationDecision === 'unknown' ? null : requestedInstructorCompensationDecision,
      },
      p_actor_user_id: userId,
    });
    if (error) throw error;
    marked = data;
  } catch (markError) {
    context.log?.error?.('calendar/attendance failed to update participant', { message: markError?.message });
    return respondTracked(context, 500, { message: 'failed_to_update_attendance' }, undefined, { error: markError });
  }

  if (marked?.outcome === 'waiver_decision_required') {
    return respond(context, 422, withUserMessage({
      message: 'ביטול גבייה מחייב לציין אם המדריך כבר נכח, כדי לדעת אם המפגש נכנס לשכר.',
      code: 'waiver_decision_required',
    }));
  }
  if (marked?.outcome === 'submitted_to_fund') {
    return respond(context, 409, withUserMessage({
      message: 'השיעור כבר הוגש לקופה, ולכן אי אפשר להחזיר אותו למצב מתוכנן. יש לבטל קודם את סימון ההגשה במסך הקופות.',
      code: 'lesson_submitted_to_fund',
    }));
  }
  if (marked?.outcome === 'version_conflict') {
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      expectedVersion: expectedParticipantVersion,
      currentVersion: marked.current_version,
    });
  }
  if (marked?.outcome !== 'updated') {
    return respond(context, 404, { message: 'instance_not_found' });
  }
  const participantBefore = marked.participant_before;
  const participantAfter = marked.participant_after;

  try {
    await logTenantAuditEvent(client, {
      orgId,
      actorUserId: userId,
      eventType: 'calendar.lesson_participant.attendance_updated',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'lesson_participant',
      resourceId: body.participant_id,
      details: {
        origin: 'api/calendar-attendance',
        lesson_instance_id: body.instance_id,
        previous_status: participantBefore.participant_status,
        next_status: participantAfter.participant_status,
        updated_fields: changedFieldNames(participantBefore, participantAfter),
      },
    });
  } catch (auditError) {
    context.log?.warn?.('calendar/attendance failed to write tenant audit (attendance)', { message: auditError?.message, participantId: body.participant_id });
  }

  // A blocked live charge is shown in the lesson dialog after the save (billing-facts.js).
  let billingWarnings = [];
  try {
    if (canManageAllLessons) billingWarnings = await loadLessonBillingWarnings(client, orgId, body.instance_id);
  } catch (warningError) {
    context.log?.warn?.('calendar/attendance failed to read the billing warnings', {
      message: warningError?.message,
      instanceId: body.instance_id,
    });
  }

  const normalizedParticipantAuditStudentId = normalizeNullableId(participant?.student_id);

  if (participantStatus === 'scheduled' && normalizedParticipantAuditStudentId) {
    const auditDetails = {
      action_label_he: 'שוחזרה נוכחות תלמיד לשיעור מתוכנן',
      lesson_instance_id: body.instance_id,
      participant_id: body.participant_id,
      previous_status: participantBefore.participant_status,
      next_status: 'scheduled',
      impacts: auditImpacts(transitionAuditPreview),
      projected: transitionAuditPreview?.projected || null,
      changes: await buildAttendanceTransitionAuditChanges(transitionAuditPreview),
      requested_instructor_compensation_decision:
        requestedInstructorCompensationDecision === 'unknown'
          ? null
          : requestedInstructorCompensationDecision,
    };

    try {
      if (auditContext?.supabase && auditContext?.orgId && auditContext?.userEmail && auditContext?.role) {
        await logAuditEvent(auditContext.supabase, {
          orgId: auditContext.orgId,
          userId,
          userEmail: auditContext.userEmail,
          userRole: auditContext.role,
          actionType: 'student.lesson_attendance_restored',
          actionCategory: AUDIT_CATEGORIES.STUDENTS,
          resourceType: 'student',
          resourceId: normalizedParticipantAuditStudentId,
          details: auditDetails,
        });
      }
    } catch (auditError) {
      context.log?.warn?.('calendar/attendance failed to write control audit (restore)', {
        message: auditError?.message,
        participantId: body.participant_id,
      });
    }

    try {
      await logTenantAuditEvent(client, {
        orgId,
        actorUserId: userId,
        eventType: 'calendar.lesson_participant.restored_to_scheduled',
        retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
        resourceType: 'lesson_participant',
        resourceId: body.participant_id,
        details: {
          origin: 'api/calendar-attendance',
          ...auditDetails,
        },
      });
    } catch (auditError) {
      context.log?.warn?.('calendar/attendance failed to write tenant audit (restore)', {
        message: auditError?.message,
        participantId: body.participant_id,
      });
    }
  }

  if (
    participantStatus !== 'scheduled'
    && normalizedParticipantAuditStudentId
    && participantBefore.participant_status !== participantStatus
  ) {
    const auditDetails = {
      action_label_he: 'עודכן סטטוס נוכחות תלמיד',
      lesson_instance_id: body.instance_id,
      participant_id: body.participant_id,
      previous_status: participantBefore.participant_status,
      next_status: participantStatus,
      impacts: auditImpacts(transitionAuditPreview),
      projected: transitionAuditPreview?.projected || null,
      changes: await buildAttendanceTransitionAuditChanges(transitionAuditPreview),
      requested_instructor_compensation_decision:
        requestedInstructorCompensationDecision === 'unknown'
          ? null
          : requestedInstructorCompensationDecision,
    };

    try {
      if (auditContext?.supabase && auditContext?.orgId && auditContext?.userEmail && auditContext?.role) {
        await logAuditEvent(auditContext.supabase, {
          orgId: auditContext.orgId,
          userId,
          userEmail: auditContext.userEmail,
          userRole: auditContext.role,
          actionType: 'student.lesson_attendance_changed',
          actionCategory: AUDIT_CATEGORIES.STUDENTS,
          resourceType: 'student',
          resourceId: normalizedParticipantAuditStudentId,
          details: auditDetails,
        });
      }
    } catch (auditError) {
      context.log?.warn?.('calendar/attendance failed to write control audit (status transition)', {
        message: auditError?.message,
        participantId: body.participant_id,
      });
    }

    try {
      await logTenantAuditEvent(client, {
        orgId,
        actorUserId: userId,
        eventType: 'calendar.lesson_participant.status_transition_applied',
        retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
        resourceType: 'lesson_participant',
        resourceId: body.participant_id,
        details: {
          origin: 'api/calendar-attendance',
          ...auditDetails,
        },
      });
    } catch (auditError) {
      context.log?.warn?.('calendar/attendance failed to write tenant audit (status transition)', {
        message: auditError?.message,
        participantId: body.participant_id,
      });
    }
  }

  return respond(context, 200, {
    message: 'participant_updated_successfully',
    ...(billingWarnings.length > 0 ? { billing_warnings: billingWarnings } : {}),
  });
}
