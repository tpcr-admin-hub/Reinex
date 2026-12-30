/* eslint-env node */
import { employeeIsActive } from '../_shared/org-row.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { withoutLessonMoney } from '../_shared/member-view.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import {
  fetchLessonMutationState,
  parseExpectedVersion,
  resolveActorInstructorId,
  respondWithVersionConflict,
} from '../_shared/calendar-editing.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  readEnv,
  UUID_PATTERN,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import {
  assertNoLeaveForLesson,
  checkInstructorRateForLesson,
  hasLessonPayDateChanged,
} from '../_shared/employee-finance.js';
import { isRecordInstant, localDateKey, localDateRangeUtc, todayKey } from '../_shared/local-time.js';
import { loadServicePriceRows, servicePriceOnDate } from '../_shared/service-prices.js';
import { checkRequestedLessonStart } from '../_shared/clock-change-rules.js';
import { loadLessonDocumentation } from '../_shared/lesson-documentation.js';
import { loadLessonBillingWarnings, loadLessonChargeChanges } from '../_shared/billing-facts.js';
import { FINANCE_LIMITS, toShekel } from '../_shared/currency.js';
import { changedFieldNames, logTenantAuditEvent, TENANT_AUDIT_RETENTION } from '../_shared/tenant-audit.js';
import { enrichLessonInstancesWithHmoCoverage } from '../_shared/calendar-hmo-coverage.js';
import {
  extractScheduleSlotFromIso,
  hasConfiguredAvailability,
  isWithinAvailabilityWindows,
} from '../_shared/instructor-availability.js';
import {
  ACTIVE_LESSON_INSTANCE_STATUSES,
  cancelLessonInstanceWithParticipants,
  completeLessonInstanceWithParticipants,
  normalizeLessonInstanceStatus,
} from '../_shared/lesson-instance-status.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { findBlockingReportParticipantIds } from '../_shared/session-reports-guards.js';
import { createActorClient } from '../_shared/history-actor.js';
import { countSubmittedParticipantsOfLesson } from '../_shared/hmo-pipeline.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { withUserMessage } from '../_shared/user-message.js';
import { isMarkedByOffice, loadOfficeUserIds } from '../_shared/instructor-marks.js';
import { clientPriceOnDate, loadClientPriceRows } from '../_shared/client-price.js';
import {
  checkLessonTemplate,
  createLessonWithParticipants,
  readLessonCreateOptions,
  resolveLessonParticipants,
} from '../_shared/lesson-create.js';

const MAX_BODY_BYTES = 128 * 1024;
const PAGE_SIZE = 1000;

function normalizeParticipantAuditRows(value) {
  return Array.isArray(value)
    ? value.filter((row) => row && typeof row === 'object' && row.participant_id)
    : [];
}

function normalizeCreatedSource(value) {
  const normalized = normalizeString(value).toLowerCase();
  if (!normalized) {
    return 'one_time';
  }
  if (['manual', 'manual_create', 'one-off', 'one_off'].includes(normalized)) {
    return 'one_time';
  }
  if (['reschedule', 'manual-reschedule'].includes(normalized)) {
    return 'manual_reschedule';
  }
  return normalized;
}

function resolveParticipantDisplayName(participant) {
  const student = participant?.student && typeof participant.student === 'object'
    ? participant.student
    : null;
  const studentProfile = student?.client_profile && typeof student.client_profile === 'object'
    ? student.client_profile
    : null;
  const profile = participant?.client_profile && typeof participant.client_profile === 'object'
    ? participant.client_profile
    : null;

  const firstName = normalizeString(studentProfile?.first_name || profile?.first_name);
  const lastName = normalizeString(studentProfile?.last_name || profile?.last_name);
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
  return fullName || 'לקוח/ה';
}

async function buildCancelInstancePreview(client, orgId, { instanceId } = {}) {
  const { data: rows, error } = await withOrgScope(client, 'lesson_participants', orgId)
    .select('id, participant_status, student:students(client_profile:client_profiles(first_name,last_name)), client_profile:client_profiles(first_name,last_name)')
    .eq('lesson_instance_id', instanceId);

  if (error) {
    throw error;
  }

  const participants = Array.isArray(rows) ? rows : [];
  const attendedParticipants = participants
    .filter((participant) => participant?.participant_status === 'attended')
    .map((participant) => ({
      id: participant.id,
      name: resolveParticipantDisplayName(participant),
    }));

  const scheduledParticipantsCount = participants.filter((participant) => participant?.participant_status === 'scheduled').length;
  const resolvedParticipantsCount = participants.length - scheduledParticipantsCount;

  return {
    total_participants: participants.length,
    scheduled_participants_count: scheduledParticipantsCount,
    resolved_participants_count: resolvedParticipantsCount,
    attended_participants: attendedParticipants,
    can_cancel: attendedParticipants.length === 0,
  };
}

function buildEditFieldChange(field, label, beforeValue, afterValue) {
  const beforeText = beforeValue === undefined ? null : beforeValue;
  const afterText = afterValue === undefined ? null : afterValue;
  return {
    field,
    label,
    before: beforeText,
    after: afterText,
    changed: String(beforeText ?? '') !== String(afterText ?? ''),
  };
}

function describeCharge(charge) {
  if (charge.blocked) return 'חיוב חסום';
  if (charge.missing_price) return 'ללא מחיר';
  return `₪${toShekel(charge.amount).toFixed(2)}`;
}

/** The charge lines of the update preview: a charge that changes, and an agreed price kept in a new service. */
function buildChargeImpacts(chargeChanges, serviceChanged) {
  return chargeChanges.flatMap(({ name, before, after }) => {
    const [from, to] = [describeCharge(before), describeCharge(after)];
    if (from !== to) {
      return [{ type: 'charge_change', severity: 'warning', label: 'חיוב', message: `החיוב של ${name}: ${from} לפני השינוי, ${to} אחריו.` }];
    }
    if (serviceChanged && after.price_source === 'agreed') {
      return [{ type: 'agreed_price_kept', severity: 'info', label: 'חיוב', message: `המחיר שנקבע לשיעור של ${name} נשאר ${to}.` }];
    }
    return [];
  });
}

function buildUpdateInstancePreview({
  existingInstance,
  target,
  leaveConflict,
  availabilityValidation,
  durationDerivedFromService,
  serviceChanged,
  schedulingOverrideBefore,
  schedulingOverrideAfter,
  submittedCount = 0,
  chargeChanges = [],
}) {
  const changes = [
    buildEditFieldChange('datetime_start', 'מועד', existingInstance.datetime_start, target.datetimeStart),
    buildEditFieldChange('duration_minutes', 'משך', existingInstance.duration_minutes, target.durationMinutes),
    buildEditFieldChange('instructor_employee_id', 'מדריך', existingInstance.instructor_employee_id, target.instructorEmployeeId),
    buildEditFieldChange('service_id', 'שירות', existingInstance.service_id, target.serviceId),
    buildEditFieldChange('status', 'סטטוס', normalizeLessonInstanceStatus(existingInstance.status) || existingInstance.status, target.status),
    buildEditFieldChange('documentation_status', 'תיעוד', existingInstance.documentation_status, target.documentationStatus),
  ].filter((change) => change.changed);

  const overrideBeforeReason = normalizeString(schedulingOverrideBefore?.reason);
  const overrideAfterReason = normalizeString(schedulingOverrideAfter?.reason);
  if (overrideBeforeReason !== overrideAfterReason) {
    changes.push({
      field: 'scheduling_override',
      label: 'חריגת שיבוץ',
      before: overrideBeforeReason || null,
      after: overrideAfterReason || null,
      changed: true,
    });
  }

  const impacts = [];

  if (changes.some((change) => ['datetime_start', 'duration_minutes', 'instructor_employee_id', 'service_id'].includes(change.field))) {
    impacts.push({
      type: 'schedule',
      severity: 'info',
      label: 'שיבוץ',
      message: 'מועד השיעור או פרטי השיבוץ יעודכנו.',
    });
  }

  // A lesson already submitted to a fund moves to another day: the fund was billed for the old day
  // (owner decision 2026-12-23). The move is still allowed; the preview's confirmation is the stop.
  const movedDay = localDateKey(target.datetimeStart) !== localDateKey(existingInstance.datetime_start);
  if (movedDay && submittedCount > 0) {
    const oldDay = localDateKey(existingInstance.datetime_start).split('-').reverse().slice(0, 2).join('.');
    impacts.push({
      type: 'hmo_submitted',
      severity: 'warning',
      label: 'הוגש לקופה',
      message: submittedCount === 1
        ? `השיעור כבר הוגש לקופה לתאריך ${oldDay}. אחרי ההעברה יש לעדכן את הקופה בתאריך החדש.`
        : `${submittedCount} משתתפים בשיעור כבר הוגשו לקופה לתאריך ${oldDay}. אחרי ההעברה יש לעדכן את הקופה בתאריך החדש.`,
    });
  }

  if (serviceChanged) {
    impacts.push({
      type: 'service',
      severity: 'warning',
      label: 'שירות',
      message: durationDerivedFromService
        ? 'השירות הוחלף, ולכן משך השיעור יעודכן לפי משך השירות החדש.'
        : 'השירות הוחלף.',
    });
  }

  impacts.push(...buildChargeImpacts(chargeChanges, serviceChanged));

  if (availabilityValidation?.override) {
    impacts.push({
      type: 'availability_override',
      severity: 'warning',
      label: 'חריגה חד-פעמית',
      message: `השיעור יישמר כחריגה: ${availabilityValidation.override.reason}`,
    });
  }

  if (availabilityValidation && availabilityValidation.ok === false) {
    impacts.push({
      type: 'availability_blocked',
      severity: 'blocking',
      label: 'זמינות',
      message: availabilityValidation.code || 'השיבוץ אינו עומד בכללי הזמינות.',
    });
  }

  if (leaveConflict) {
    impacts.push({
      type: 'leave_conflict',
      severity: 'blocking',
      label: 'היעדרות מדריך',
      message: leaveConflict.message || 'המדריך/ה לא זמין/ה בתאריך הזה בגלל היעדרות.',
    });
  }

  if (changes.length > 0) {
    impacts.push({
      type: 'financial_resync',
      severity: 'info',
      label: 'חיוב ושכר',
      message: 'אחרי השמירה החיוב והשכר של השיעור יחושבו לפי הפרטים החדשים.',
    });
  }

  return {
    can_apply: !leaveConflict && (!availabilityValidation || availabilityValidation.ok !== false),
    changes,
    impacts,
    validations: {
      availability: availabilityValidation
        ? {
            ok: availabilityValidation.ok !== false,
            code: availabilityValidation.code || null,
            override_reason: availabilityValidation.override?.reason || null,
          }
        : null,
      leave: leaveConflict
        ? {
            ok: false,
            message: leaveConflict.message || null,
            code: leaveConflict.code || null,
          }
        : { ok: true },
    },
    target,
  };
}

function normalizeSchedulingOverrideMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { metadata: {}, override: null };
  }

  const nextMetadata = { ...metadata };
  const rawOverride = metadata.scheduling_override;
  if (!rawOverride || typeof rawOverride !== 'object' || Array.isArray(rawOverride)) {
    return { metadata: nextMetadata, override: null };
  }

  const reason = normalizeString(rawOverride.reason);
  if (!reason) {
    delete nextMetadata.scheduling_override;
    return { metadata: nextMetadata, override: null };
  }

  const normalizedOverride = {
    type: 'one_time_exception',
    reason,
    ...(normalizeString(rawOverride.reason_code) ? { reason_code: normalizeString(rawOverride.reason_code) } : {}),
    created_by_ui: rawOverride.created_by_ui === true,
    created_at: normalizeString(rawOverride.created_at) || new Date().toISOString(),
  };

  nextMetadata.scheduling_override = normalizedOverride;
  return { metadata: nextMetadata, override: normalizedOverride };
}

function buildSchedulingOverrideAuditDetails(metadata) {
  return { scheduling_override_used: Boolean(normalizeString(metadata?.scheduling_override?.reason)) };
}

function normalizePositiveDurationMinutes(value) {
  const durationMinutes = Number(value);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return null;
  }
  return Math.round(durationMinutes);
}

/** The active service, with its price on `onDate` (the lesson's start; service-prices.js). */
async function loadActiveServiceForCalendar(client, orgId, serviceId, { onDate = null } = {}) {
  const { data, error } = await withOrgScope(client, 'Services', orgId)
    .select('id, duration_minutes, is_active')
    .eq('id', serviceId)
    .eq('is_active', true)
    .maybeSingle();

  if (error) {
    throw error;
  }
  if (!data) {
    return null;
  }

  const priceRows = await loadServicePriceRows(client, orgId);
  return {
    ...data,
    default_customer_charge_amount: servicePriceOnDate(priceRows, data.id, localDateKey(onDate) || todayKey()),
  };
}

/**
 * The price typed for a lesson of clients added directly (one-time customers). Returns
 * `{ agreedPrice }` in agorot, saved on their participants of this lesson only, or null when none was
 * typed and the price in force on the lesson's date applies.
 */
async function resolveDirectClientPrice(client, orgId, { body, service, clientProfileIds, lessonDate }) {
  if (clientProfileIds.length === 0) return { agreedPrice: null };
  const rawAmount = body.direct_client_charge_amount ?? body.directClientChargeAmount ?? null;
  const amount = rawAmount === null || rawAmount === '' ? null : Number(rawAmount);
  if (amount !== null && (!Number.isInteger(amount) || amount < 0 || amount > FINANCE_LIMITS.MAX_CHARGE_AMOUNT_AGOROT)) {
    return {
      refusal: withUserMessage({ message: 'יש להקליד מחיר בין 0 ל-10,000 ₪.', code: 'invalid_direct_client_charge_amount' }),
    };
  }

  if (amount !== null) return { agreedPrice: amount };

  const priceRows = await loadClientPriceRows(client, orgId, clientProfileIds);
  const hasPrice = (clientProfileId) => (
    (clientPriceOnDate(priceRows, clientProfileId, lessonDate) ?? service.default_customer_charge_amount ?? null) !== null
  );
  if (clientProfileIds.every(hasPrice)) return { agreedPrice: null };
  return {
    refusal: withUserMessage({
      message: 'לשירות אין מחיר בתאריך הזה. יש להקליד מחיר לשיעור.',
      code: 'missing_direct_client_charge_amount',
    }),
  };
}

async function validateLessonInstanceAvailability(client, orgId, {
  instructorEmployeeId,
  serviceId,
  datetimeStart,
  durationMinutes,
  metadata,
  instructorChanged,
}) {
  if (instructorChanged && !await employeeIsActive(client, orgId, instructorEmployeeId)) {
    return { ok: false, code: 'instructor_not_active' };
  }
  const { data, error } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
    .select('employee_id, service_id, availability_windows')
    .eq('employee_id', instructorEmployeeId)
    .eq('service_id', serviceId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (!data) {
    return { ok: false, code: 'missing_instructor_service_capability' };
  }

  const { override } = normalizeSchedulingOverrideMetadata(metadata);
  if (override) {
    return { ok: true, code: null, override };
  }

  if (!hasConfiguredAvailability(data.availability_windows)) {
    return { ok: false, code: 'missing_instructor_service_availability' };
  }

  const slot = extractScheduleSlotFromIso(datetimeStart);
  if (!slot) {
    return { ok: false, code: 'invalid_datetime_start' };
  }

  if (!isWithinAvailabilityWindows({
    availabilityWindows: data.availability_windows,
    day: slot.day,
    startTime: slot.startTime,
    durationMinutes,
  })) {
    return { ok: false, code: 'outside_instructor_service_availability' };
  }

  return { ok: true, code: null, override: null };
}

/**
 * GET /api/calendar/instances
 * Query params:
 *   - org_id (required)
 *   - date (YYYY-MM-DD, optional, defaults to today)
 *   - start_date (YYYY-MM-DD, optional, for range queries)
 *   - end_date (YYYY-MM-DD, optional, for range queries)
 *   - instructor_id (UUID, optional, filter by instructor)
 *
 * Returns: Array of lesson instances with embedded participants, students, services, and instructors
 */
export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('calendar/instances missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('calendar/instances missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authClient = createSupabaseAdminClient(adminConfig);

  let authResult;
  try {
    authResult = await authClient.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('calendar/instances failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  // Writes carry the user to history_log (api/_shared/history-actor.js).
  const supabase = createActorClient(adminConfig, { userId, requestId: context.invocationId });
  const body = parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'calendar/instances' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }
  attachErrorTracking(context, req, supabase, { orgId, userId, metadata: { endpoint: 'calendar' } });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('calendar/instances failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, { error: membershipError });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const canManageAll = isAdminOrOffice(role);

  if (method === 'GET') {
    return await handleGetInstances(context, req, { client: supabase, orgId }, userId, canManageAll);
  }

  if (method === 'POST') {
    // Scheduling is the office's: an instructor does not put a student in the calendar.
    if (!canManageAll) return respond(context, 403, { message: 'forbidden' });
    return await handleCreateInstance(context, body, { client: supabase, orgId }, supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      role,
      canManageAll,
    });
  }

  if (method === 'PUT') {
    return await handleUpdateInstance(context, req, body, { client: supabase, orgId }, supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      role,
      canManageAll,
    });
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}

async function handleGetInstances(context, req, dbContext, userId, canManageAll) {
  const { client, orgId } = dbContext;
  const queryParams = req.query || {};
  
  // Parse date parameters
  const dateParam = normalizeString(queryParams.date);
  const startDateParam = normalizeString(queryParams.start_date || queryParams.start);
  const endDateParam = normalizeString(queryParams.end_date || queryParams.end);
  const instructorIdParam = normalizeString(queryParams.instructor_id);
  const studentIdParam = normalizeString(queryParams.student_id);
  const clientProfileIdParam = normalizeString(queryParams.client_profile_id || queryParams.clientProfileId);

  // Determine date range
  let startDate, endDate;
  
  if (startDateParam && endDateParam) {
    // Range query
    startDate = startDateParam;
    endDate = endDateParam;
  } else if (dateParam) {
    // Single date query (day view)
    startDate = dateParam;
    endDate = dateParam;
  } else {
    // Default to today
    const today = todayKey();
    startDate = today;
    endDate = today;
  }

  // Validate date format (YYYY-MM-DD)
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRegex.test(startDate) || !dateRegex.test(endDate)) {
    return respond(context, 400, { message: 'invalid_date_format_use_yyyy_mm_dd' });
  }

  const utcBounds = localDateRangeUtc(startDate, endDate);
  if (!utcBounds) {
    return respond(context, 400, { message: 'invalid_date_range' });
  }

  // Build query
  const participantsJoin = studentIdParam || clientProfileIdParam ? 'lesson_participants!inner' : 'lesson_participants';

  // Built again for every page of the range.
  const buildInstancesQuery = (instructorId) => {
    let instancesQuery = withOrgScope(client, 'lesson_instances', orgId)
      .select(`
        id,
        template_id,
        datetime_start,
        duration_minutes,
        instructor_employee_id,
        service_id,
        status,
        version,
        created_source,
        metadata,
        created_at,
        updated_at,
        participants:${participantsJoin}(
          id,
          client_profile_id,
          student_id,
          participant_status,
          version,
          documentation_ref,
          reminder_sent,
          reminder_seen,
          attendance_confirmed_at,
          attendance_confirmed_by,
          documented_at,
          metadata,
          charge_waived_at,
          student:students(
            id,
            client_profile_id,
            client_profile:client_profiles(
              id,
              first_name,
              middle_name,
              last_name,
              phone,
              email,
              default_notification_method,
              safety_note
            )
          ),
          client_profile:client_profiles(
            id,
            first_name,
            middle_name,
            last_name,
            phone,
            email,
            default_notification_method,
            safety_note
          )
        ),
        service:Services(
          id,
          name,
          color,
          is_active,
          report_form_id
        ),
        instructor:Employees(
          id,
          first_name,
          middle_name,
          last_name,
          email
        )
      `)
      .gte('datetime_start', utcBounds.startIso)
      .lt('datetime_start', utcBounds.endExclusiveIso || utcBounds.endIso)
      .order('datetime_start', { ascending: true })
      .order('id', { ascending: true });

    if (instructorIdParam) {
      instancesQuery = instancesQuery.eq('instructor_employee_id', instructorIdParam);
    }
    if (studentIdParam) {
      instancesQuery = instancesQuery.eq('participants.student_id', studentIdParam);
    }
    if (clientProfileIdParam) {
      instancesQuery = instancesQuery.eq('participants.client_profile_id', clientProfileIdParam);
    }
    if (instructorId) {
      instancesQuery = instancesQuery.eq('instructor_employee_id', instructorId);
    }
    return instancesQuery;
  };

  // Non-admin/office users: filter by their instructor record
  let ownInstructorId = null;
  if (!canManageAll) {
    const { instructorId, error: instructorError } = await resolveActorInstructorId(client, orgId, userId);

    if (instructorError) {
      context.log?.error?.('calendar/instances failed to find instructor', { message: instructorError.message });
      return respondTracked(context, 500, { message: 'failed_to_load_instructor' }, undefined, { error: instructorError });
    }

    if (!instructorId) {
      // User is not an instructor, return empty array
      return respond(context, 200, []);
    }

    ownInstructorId = instructorId;
  }

  // One request returns at most 1000 rows, and a busy farm passes that in a few weeks.
  const instances = [];
  let error = null;
  for (let from = 0; ; from += PAGE_SIZE) {
    const page = await buildInstancesQuery(ownInstructorId).range(from, from + PAGE_SIZE - 1);
    if (page.error) {
      error = page.error;
      break;
    }
    instances.push(...(page.data || []));
    if (!page.data || page.data.length < PAGE_SIZE) break;
  }

  if (error) {
    context.log?.error?.('calendar/instances failed to fetch instances', { 
      message: error.message,
      code: error.code,
      details: error.details,
    });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error });
  }

  const clientProfileIds = Array.from(new Set(
    (instances || []).flatMap((instance) => (
      Array.isArray(instance.participants)
        ? instance.participants.map((participant) => participant?.client_profile_id).filter(Boolean)
        : []
    )),
  ));

  const clientProfileIdByStudentId = new Map();
  for (const instance of instances || []) {
    for (const participant of Array.isArray(instance?.participants) ? instance.participants : []) {
      if (participant?.student_id && participant?.client_profile_id) {
        clientProfileIdByStudentId.set(participant.student_id, participant.client_profile_id);
      }
    }
  }

  const primaryGuardianLinkByClientProfile = new Map();
  const { data: clientGuardianLinks, error: linksError } = await selectInChunks(
    () => withOrgScope(client, 'client_guardians', orgId)
      .select('client_profile_id, guardian_id, relationship, is_primary, created_at')
      .order('client_profile_id', { ascending: true })
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true })
      .order('guardian_id', { ascending: true }),
    'client_profile_id',
    clientProfileIds,
    { pageSize: PAGE_SIZE },
  );
  if (linksError) {
    context.log?.error?.('calendar/instances failed to fetch client_guardians links', { message: linksError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error: linksError });
  }
  for (const link of clientGuardianLinks) {
    if (!link?.client_profile_id || !link?.guardian_id) continue;
    if (!primaryGuardianLinkByClientProfile.has(link.client_profile_id)) {
      primaryGuardianLinkByClientProfile.set(link.client_profile_id, link);
    }
  }

  const { data: guardians, error: guardiansError } = await selectInChunks(
    () => withOrgScope(client, 'guardians', orgId).select('id, first_name, middle_name, last_name, phone, email'),
    'id',
    Array.from(new Set(Array.from(primaryGuardianLinkByClientProfile.values()).map((link) => link.guardian_id))),
  );
  if (guardiansError) {
    context.log?.error?.('calendar/instances failed to fetch guardians', { message: guardiansError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error: guardiansError });
  }
  const guardiansById = new Map(guardians.map((guardian) => [guardian.id, guardian]));

  let documentation;
  try {
    documentation = await loadLessonDocumentation(client, orgId, instances);
  } catch (documentationError) {
    context.log?.error?.('calendar/instances failed to load the session reports', { message: documentationError?.message });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error: documentationError });
  }

  // An absence that an instructor marked waits for the office until someone there marks or approves it.
  // An instructor learns which marks the office already closed (instructorMarkRefusal).
  let officeUserIds;
  try {
    officeUserIds = await loadOfficeUserIds(client, orgId);
  } catch (officeError) {
    context.log?.error?.('calendar/instances failed to load the office accounts', { message: officeError?.message });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error: officeError });
  }

  // Transform data for frontend consumption
  const transformedInstances = (instances || []).map(instance => {
    const participants = Array.isArray(instance.participants) 
      ? instance.participants.map((p) => {
          const resolvedProfile = p.client_profile || p.student?.client_profile || null;
          const resolvedClientProfileId = p.client_profile_id || p.student?.client_profile_id || resolvedProfile?.id || null;
          const resolvedGuardianLink = primaryGuardianLinkByClientProfile.get(resolvedClientProfileId);
          const resolvedGuardian = resolvedGuardianLink?.guardian_id ? guardiansById.get(resolvedGuardianLink.guardian_id) : null;

          return {
            id: p.id,
            client_profile_id: resolvedClientProfileId,
            student_id: p.student_id,
            participant_status: p.participant_status,
            version: p.version ?? 1,
            documentation_ref: p.documentation_ref,
            reminder_sent: p.reminder_sent,
            reminder_seen: p.reminder_seen,
            attendance_confirmed_at: p.attendance_confirmed_at,
            ...(canManageAll ? {
              charge_waived_at: p.charge_waived_at ?? null,
              absence_awaits_office: p.participant_status === 'no_show'
                && Boolean(p.attendance_confirmed_by) && !officeUserIds.has(p.attendance_confirmed_by),
            } : { mark_closed_by_office: isMarkedByOffice(p, officeUserIds) }),
            documented_at: p.documented_at,
            metadata: p.metadata && typeof p.metadata === 'object' ? p.metadata : {},
            client_profile: resolvedProfile ? {
              id: resolvedProfile.id,
              first_name: resolvedProfile.first_name,
              middle_name: resolvedProfile.middle_name,
              last_name: resolvedProfile.last_name,
              full_name: [resolvedProfile.first_name, resolvedProfile.middle_name, resolvedProfile.last_name]
                .filter(Boolean)
                .join(' '),
              phone: resolvedProfile.phone ?? null,
              email: resolvedProfile.email ?? null,
              default_notification_method: resolvedProfile.default_notification_method ?? 'whatsapp',
              // Shown only in the lesson window: not in the calendar, a reminder or a message.
              safety_note: resolvedProfile.safety_note ?? null,
              primary_guardian: resolvedGuardian ? {
                id: resolvedGuardian.id,
                first_name: resolvedGuardian.first_name,
                middle_name: resolvedGuardian.middle_name,
                last_name: resolvedGuardian.last_name,
                phone: resolvedGuardian.phone ?? null,
                email: resolvedGuardian.email ?? null,
                relationship: resolvedGuardianLink.relationship ?? null,
                is_primary: resolvedGuardianLink.is_primary ?? true,
              } : null,
            } : null,
            student: p.student ? {
              id: p.student.id,
              client_profile_id: resolvedClientProfileId,
              first_name: resolvedProfile?.first_name || '',
              middle_name: resolvedProfile?.middle_name || null,
              last_name: resolvedProfile?.last_name || '',
              full_name: [resolvedProfile?.first_name, resolvedProfile?.middle_name, resolvedProfile?.last_name]
                .filter(Boolean)
                .join(' '),
              phone: resolvedProfile?.phone ?? null,
              email: resolvedProfile?.email ?? null,
              default_notification_method: resolvedProfile?.default_notification_method ?? 'whatsapp',
              primary_guardian: resolvedGuardian ? {
                id: resolvedGuardian.id,
                first_name: resolvedGuardian.first_name,
                middle_name: resolvedGuardian.middle_name,
                last_name: resolvedGuardian.last_name,
                phone: resolvedGuardian.phone ?? null,
                email: resolvedGuardian.email ?? null,
                relationship: resolvedGuardianLink.relationship ?? null,
                is_primary: resolvedGuardianLink.is_primary ?? true,
              } : null,
            } : null,
          };
        })
      : [];

    return {
      id: instance.id,
      template_id: instance.template_id,
      datetime_start: instance.datetime_start,
      duration_minutes: instance.duration_minutes,
      instructor_employee_id: instance.instructor_employee_id,
      service_id: instance.service_id,
      status: normalizeLessonInstanceStatus(instance.status) || instance.status,
      documentation_status: documentation.get(instance.id) || null,
      version: instance.version ?? 1,
      created_source: instance.created_source,
      metadata: instance.metadata,
      created_at: instance.created_at,
      updated_at: instance.updated_at,
      participants,
      service: instance.service ? {
        id: instance.service.id,
        service_name: instance.service.name,
        color: instance.service.color,
        is_active: instance.service.is_active,
        report_form_id: instance.service.report_form_id || null,
      } : null,
      instructor: instance.instructor ? {
        id: instance.instructor.id,
        first_name: instance.instructor.first_name,
        middle_name: instance.instructor.middle_name,
        last_name: instance.instructor.last_name,
        full_name: [instance.instructor.first_name, instance.instructor.middle_name, instance.instructor.last_name]
          .filter(Boolean)
          .join(' '),
        email: instance.instructor.email,
      } : null,
    };
  });

  if (!canManageAll) return respond(context, 200, transformedInstances.map(withoutLessonMoney));
  const enrichedInstances = await enrichLessonInstancesWithHmoCoverage(client, orgId, transformedInstances);
  return respond(context, 200, enrichedInstances);
}

async function handleCreateInstance(context, body, dbContext, supabase, authContext) {
  const { client, orgId } = dbContext;
  const { userId, userEmail, role } = authContext;
  // Validate required fields
  if (!body.datetime_start) {
    return respond(context, 400, { message: 'missing_datetime_start' });
  }
  if (!isRecordInstant(body.datetime_start)) {
    return respond(context, 400, { message: 'invalid_datetime_start' });
  }
  const createOptions = readLessonCreateOptions(body);
  if (createOptions.refusal) return respond(context, 400, createOptions.refusal);
  // A start inside the hour the clock skips (spring forward) does not exist.
  const clockChangeRefusal = checkRequestedLessonStart(body);
  if (clockChangeRefusal) return respond(context, 422, clockChangeRefusal);
  if (!body.instructor_employee_id) {
    return respond(context, 400, { message: 'missing_instructor_employee_id' });
  }
  if (!body.service_id) {
    return respond(context, 400, { message: 'missing_service_id' });
  }
  const studentIds = Array.isArray(body.student_ids) ? body.student_ids.filter(Boolean) : [];
  const clientProfileIds = Array.isArray(body.client_profile_ids || body.clientProfileIds)
    ? (body.client_profile_ids || body.clientProfileIds).filter(Boolean)
    : [];
  if (studentIds.length === 0 && clientProfileIds.length === 0) {
    return respond(context, 400, { message: 'missing_or_invalid_participants' });
  }

  const requestedStatus = body.status === undefined ? 'scheduled' : normalizeLessonInstanceStatus(body.status);
  const createdSource = normalizeCreatedSource(body.created_source);
  const normalizedSchedulingMetadata = normalizeSchedulingOverrideMetadata(body.metadata);
  if (!ACTIVE_LESSON_INSTANCE_STATUSES.has(requestedStatus)) {
    return respond(context, 400, { message: 'invalid_status' });
  }
  if (!['weekly_generation', 'one_time', 'manual_reschedule', 'migration'].includes(createdSource)) {
    return respond(context, 400, { message: 'invalid_created_source' });
  }

  // Verify instructor exists
  if (!UUID_PATTERN.test(String(body.instructor_employee_id))) {
    return respond(context, 400, { message: 'invalid_instructor_employee_id' });
  }
  if (!UUID_PATTERN.test(String(body.service_id))) {
    return respond(context, 400, { message: 'invalid_service_id' });
  }
  const { data: instructor, error: instructorError } = await withOrgScope(client, 'Employees', orgId)
    .select('id')
    .eq('id', body.instructor_employee_id)
    .eq('is_active', true)
    .maybeSingle();

  if (instructorError) {
    return respondTracked(context, 500, { message: 'failed_to_validate_instructor' }, undefined, { error: instructorError });
  }
  if (!instructor) {
    return respond(context, 400, { message: 'invalid_instructor_employee_id' });
  }

  // Verify service exists
  let service;
  try {
    service = await loadActiveServiceForCalendar(client, orgId, body.service_id, { onDate: body.datetime_start });
  } catch (serviceError) {
    context.log?.error?.('calendar/instances failed to load service on create', {
      message: serviceError.message,
      serviceId: body.service_id,
    });
    return respondTracked(context, 500, { message: 'failed_to_load_service' }, undefined, { error: serviceError });
  }

  if (!service) {
    return respond(context, 400, { message: 'invalid_service_id' });
  }

  const serviceDurationMinutes = normalizePositiveDurationMinutes(service.duration_minutes);
  if (serviceDurationMinutes == null) {
    return respond(context, 400, { message: 'invalid_service_duration' });
  }

  let participants;
  try {
    const templateRefusal = await checkLessonTemplate(client, orgId, body.template_id);
    if (templateRefusal) return respond(context, 400, templateRefusal);

    const resolved = await resolveLessonParticipants(client, orgId, { studentIds, clientProfileIds });
    if (resolved.refusal) return respond(context, 400, resolved.refusal);
    participants = resolved.participants;

    const price = await resolveDirectClientPrice(client, orgId, {
      body,
      service,
      clientProfileIds,
      lessonDate: localDateKey(body.datetime_start),
    });
    if (price.refusal) return respond(context, 400, price.refusal);
    participants = participants.map((participant) => ({
      ...participant,
      agreed_price_agorot: clientProfileIds.includes(participant.client_profile_id) ? price.agreedPrice : null,
    }));
  } catch (participantsError) {
    context.log?.error?.('calendar/instances failed to validate participants', { message: participantsError?.message, orgId });
    return respondTracked(context, 500, { message: 'failed_to_validate_participants' }, undefined, { error: participantsError });
  }

  const leaveConflict = await assertNoLeaveForLesson(client, orgId, {
    employeeId: body.instructor_employee_id,
    date: localDateKey(body.datetime_start),
  });

  if (leaveConflict) {
    return respond(context, 409, leaveConflict);
  }

  try {
    const availabilityValidation = await validateLessonInstanceAvailability(client, orgId, {
      instructorEmployeeId: body.instructor_employee_id,
      serviceId: body.service_id,
      datetimeStart: body.datetime_start,
      durationMinutes: serviceDurationMinutes,
      metadata: normalizedSchedulingMetadata.metadata,
      instructorChanged: false, // checked above
    });

    if (!availabilityValidation.ok) {
      return respond(context, 409, { message: availabilityValidation.code });
    }
  } catch (availabilityError) {
    context.log?.error?.('calendar/instances failed to validate instructor availability on create', {
      message: availabilityError?.message,
      instructorEmployeeId: body.instructor_employee_id,
      serviceId: body.service_id,
    });
    return respondTracked(context, 500, { message: 'failed_to_validate_instructor_availability' }, undefined, { error: availabilityError });
  }

  // A person choosing an instructor, service and date must choose one that pays. Lessons the
  // system makes (template generation, imports) are written elsewhere and never pass through here.
  const rateCheck = await checkInstructorRateForLesson(client, {
    orgId,
    instructorEmployeeId: body.instructor_employee_id,
    serviceId: body.service_id,
    lessonDate: body.datetime_start,
  }, context);
  if (rateCheck?.error) return respondTracked(context, 500, rateCheck.body, undefined, { error: rateCheck.error });
  if (rateCheck) return respond(context, 422, rateCheck.body);

  let saved;
  try {
    saved = await createLessonWithParticipants(client, orgId, {
      lesson: {
        template_id: body.template_id || null,
        datetime_start: body.datetime_start,
        duration_minutes: serviceDurationMinutes,
        instructor_employee_id: body.instructor_employee_id,
        service_id: body.service_id,
        status: requestedStatus,
        documentation_status: body.documentation_status || 'undocumented',
        created_source: createdSource,
        metadata: normalizedSchedulingMetadata.metadata,
      },
      participants,
      idempotencyKey: createOptions.idempotencyKey,
      acknowledgedInstanceIds: createOptions.acknowledgedInstanceIds,
      userId,
    });
  } catch (createError) {
    context.log?.error?.('calendar/instances failed to create instance', {
      message: createError?.message,
      code: createError?.code,
      details: createError?.details,
    });
    return respondTracked(context, 500, { message: 'failed_to_create_instance' }, undefined, {
      error: createError,
      metadata: { provider_code: createError?.code || 'instance_insert_failed' },
    });
  }
  if (saved.refusal) return respond(context, 409, saved.refusal);

  const instance = saved.lesson;
  // A repeated request: the lesson and its audit events exist from the first one.
  if (!saved.created) {
    return respond(context, 200, { id: instance.id, message: 'instance_already_created' });
  }

  try {
    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail,
      userRole: role,
      actionType: AUDIT_ACTIONS.CALENDAR_INSTANCE_CREATED,
      actionCategory: AUDIT_CATEGORIES.CALENDAR,
      resourceType: 'lesson_instance',
      resourceId: instance.id,
      details: {
        action_label_he: 'נוצר שיעור',
        datetime_start: instance.datetime_start,
        duration_minutes: serviceDurationMinutes,
        instructor_employee_id: instance.instructor_employee_id,
        service_id: instance.service_id,
        student_ids: studentIds,
        client_profile_ids: clientProfileIds,
        created_source: instance.created_source,
        ...buildSchedulingOverrideAuditDetails(normalizedSchedulingMetadata.metadata),
      },
    });
  } catch (auditError) {
    context.log?.error?.('calendar/instances failed to write audit event (create)', {
      message: auditError?.message,
      instanceId: instance?.id,
    });
  }

  try {
    await logTenantAuditEvent(client, {
      orgId,
      actorUserId: userId,
      eventType: 'calendar.instance.created',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'lesson_instance',
      resourceId: instance.id,
      details: {
        origin: 'api/calendar',
        student_ids: studentIds,
        client_profile_ids: clientProfileIds,
        ...buildSchedulingOverrideAuditDetails(normalizedSchedulingMetadata.metadata),
      },
    });
  } catch (auditError) {
    context.log?.warn?.('calendar/instances failed to write tenant audit event (create)', {
      message: auditError?.message,
      instanceId: instance?.id,
    });
  }

  return respond(context, 201, { id: instance.id, message: 'instance_created_successfully' });
}

async function handleUpdateInstance(context, req, body, dbContext, supabase, authContext) {
  const { client, orgId } = dbContext;
  const { userId, userEmail, role, canManageAll } = authContext;
  const action = normalizeString(body.action).toLowerCase();
  const isPreviewUpdate = action === 'preview-update-instance';
  const respondTrackedCalendarError = ({ status = 500, message, error, metadata = {} }) => respondTrackedError(context, req, supabase, {
    status,
    message,
    orgId,
    userId,
    error,
    metadata: {
      endpoint: 'calendar/instances',
      action: action || null,
      instance_id: body?.id || null,
      ...metadata,
    },
  });

  if (!body.id) {
    return respond(context, 400, { message: 'missing_instance_id' });
  }

  const expectedVersion = parseExpectedVersion(body.version, body.expected_version, body.expectedVersion);

  const { error: mutationStateError, result: mutationState } = await fetchLessonMutationState(client, orgId, {
    instanceId: body.id,
  });

  if (mutationStateError) {
    context.log?.error?.('calendar/instances failed to load mutation state', { message: mutationStateError.message, instanceId: body.id });
    return respondTrackedCalendarError({
      message: 'failed_to_load_instance',
      error: mutationStateError,
    });
  }

  const existingInstance = mutationState.instance;

  if (!existingInstance) {
    return respond(context, 404, { message: 'instance_not_found' });
  }


  if (expectedVersion !== null && existingInstance.version !== expectedVersion) {
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_instance',
      resourceId: body.id,
      expectedVersion,
      currentVersion: existingInstance.version,
    });
  }

  // Instructors (non-admin/office) can only update their own lessons
  if (!canManageAll) {
    const { instructorId, error: instructorError } = await resolveActorInstructorId(client, orgId, userId);
    if (instructorError) {
      context.log?.error?.('calendar/instances failed to resolve actor instructor', { message: instructorError.message, userId });
      return respondTrackedCalendarError({
        message: 'failed_to_resolve_actor_instructor',
        error: instructorError,
      });
    }

    if (!instructorId || instructorId !== existingInstance.instructor_employee_id) {
      return respond(context, 403, { message: 'forbidden_can_only_update_your_own_lessons' });
    }

    if (action === 'preview-cancel-instance') {
      return respond(context, 403, { message: 'forbidden_instructors_cannot_preview_instance_cancellation' });
    }

    if (isPreviewUpdate) {
      return respond(context, 403, { message: 'forbidden_instructors_cannot_preview_instance_updates' });
    }

    const allowedStatusUpdates = new Set(['completed']);
    const requestedStatus = normalizeLessonInstanceStatus(body.status);
    const hasOtherUpdates = [
      'datetime_start',
      'duration_minutes',
      'instructor_employee_id',
      'service_id',
      'documentation_status',
      'metadata',
    ].some((field) => Object.prototype.hasOwnProperty.call(body, field));

    if (hasOtherUpdates) {
      return respond(context, 403, { message: 'forbidden_instructors_can_only_report_attendance_status' });
    }

    if (!allowedStatusUpdates.has(requestedStatus)) {
      return respond(context, 400, { message: 'invalid_status_update' });
    }

    if (existingInstance.status !== 'scheduled') {
      return respond(context, 409, { message: 'instance_not_in_reportable_state' });
    }

    body.status = requestedStatus;
  }

  if (action === 'preview-cancel-instance') {
    if (!canManageAll) {
      return respond(context, 403, { message: 'forbidden' });
    }

    try {
      const preview = await buildCancelInstancePreview(client, orgId, { instanceId: body.id });
      return respond(context, 200, {
        action,
        instance_id: body.id,
        instance_status: normalizeLessonInstanceStatus(existingInstance.status) || existingInstance.status || 'scheduled',
        instance_version: existingInstance.version,
        preview,
      });
    } catch (previewError) {
      context.log?.error?.('calendar/instances failed to build cancellation preview', {
        message: previewError?.message,
        instanceId: body.id,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_build_status_change_preview',
        error: previewError,
      });
    }
  }

  if (body.status !== undefined) {
  const normalizedStatus = normalizeLessonInstanceStatus(body.status);
  if (!ACTIVE_LESSON_INSTANCE_STATUSES.has(normalizedStatus)) {
      return respond(context, 400, { message: 'invalid_status' });
    }
    body.status = normalizedStatus;
  }

  if (body.datetime_start !== undefined) {
    if (!isRecordInstant(body.datetime_start)) return respond(context, 400, { message: 'invalid_datetime_start' });
    // A start moved into the hour the clock skips (spring forward) does not exist.
    const clockChangeRefusal = checkRequestedLessonStart(body);
    if (clockChangeRefusal) return respond(context, 422, clockChangeRefusal);
  }

  const targetInstructorId = body.instructor_employee_id || existingInstance.instructor_employee_id;
  const targetDate = localDateKey(body.datetime_start || existingInstance.datetime_start);
  const hasServiceUpdate = Object.prototype.hasOwnProperty.call(body, 'service_id');
  const requestedServiceId = hasServiceUpdate ? body.service_id : undefined;
  const targetServiceId = requestedServiceId || existingInstance.service_id;
  const serviceChanged = hasServiceUpdate && String(requestedServiceId || '') !== String(existingInstance.service_id || '');
  let targetDurationMinutes = existingInstance.duration_minutes;
  let durationDerivedFromService = false;
  if (serviceChanged) {
    let nextService;
    try {
      nextService = await loadActiveServiceForCalendar(client, orgId, targetServiceId);
    } catch (serviceError) {
      context.log?.error?.('calendar/instances failed to load service on update', {
        message: serviceError.message,
        instanceId: body.id,
        serviceId: targetServiceId,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_load_service',
        error: serviceError,
        metadata: { service_id: targetServiceId },
      });
    }

    if (!nextService) {
      return respond(context, 400, { message: 'invalid_service_id' });
    }

    const nextServiceDurationMinutes = normalizePositiveDurationMinutes(nextService.duration_minutes);
    if (nextServiceDurationMinutes == null) {
      return respond(context, 400, { message: 'invalid_service_duration' });
    }

    targetDurationMinutes = nextServiceDurationMinutes;
    durationDerivedFromService = true;
  }
  const targetMetadata = body.metadata !== undefined
    ? normalizeSchedulingOverrideMetadata(body.metadata).metadata
    : (existingInstance.metadata || {});
  const schedulingOverrideBefore = normalizeSchedulingOverrideMetadata(existingInstance.metadata || {}).override;
  const schedulingOverrideAfter = normalizeSchedulingOverrideMetadata(targetMetadata).override;
  const scheduleChanged = [
    'datetime_start',
    'instructor_employee_id',
    'service_id',
    'metadata',
  ].some((field) => Object.prototype.hasOwnProperty.call(body, field)) || durationDerivedFromService;

  let leaveConflict = null;
  if (targetInstructorId && targetDate) {
    leaveConflict = await assertNoLeaveForLesson(client, orgId, {
      employeeId: targetInstructorId,
      date: targetDate,
    });

    if (leaveConflict && !isPreviewUpdate) {
      return respond(context, 409, leaveConflict);
    }
  }

  let availabilityValidation = null;
  if (scheduleChanged) {
    try {
      availabilityValidation = await validateLessonInstanceAvailability(client, orgId, {
        instructorEmployeeId: targetInstructorId,
        serviceId: targetServiceId,
        datetimeStart: body.datetime_start || existingInstance.datetime_start,
        durationMinutes: targetDurationMinutes,
        metadata: targetMetadata,
        instructorChanged: String(targetInstructorId || '') !== String(existingInstance.instructor_employee_id || ''),
      });

      if (!availabilityValidation.ok && !isPreviewUpdate) {
        return respond(context, 409, { message: availabilityValidation.code });
      }
    } catch (availabilityError) {
      context.log?.error?.('calendar/instances failed to validate instructor availability on update', {
        message: availabilityError?.message,
        instanceId: body.id,
        instructorEmployeeId: targetInstructorId,
        serviceId: targetServiceId,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_validate_instructor_availability',
        error: availabilityError,
        metadata: {
          instructor_employee_id: targetInstructorId,
          service_id: targetServiceId,
        },
      });
    }
  }

  // Moving a lesson to another instructor, service or day is a person's choice, so it must land on
  // a combination that pays. Marking the outcome or completing the lesson is never blocked.
  const instructorChanged = String(targetInstructorId || '') !== String(existingInstance.instructor_employee_id || '');
  // Pay is counted on the lesson's date in Israel, so compare that date, not the UTC one.
  const lessonDateChanged = hasLessonPayDateChanged(existingInstance.datetime_start, body.datetime_start);
  if (instructorChanged || serviceChanged || lessonDateChanged) {
    const rateCheck = await checkInstructorRateForLesson(client, {
      orgId,
      instructorEmployeeId: targetInstructorId,
      serviceId: targetServiceId,
      lessonDate: body.datetime_start || existingInstance.datetime_start,
    }, context);
    if (rateCheck?.error) {
      return respondTrackedCalendarError({
        message: rateCheck.body.message,
        error: rateCheck.error,
        metadata: { instructor_employee_id: targetInstructorId, service_id: targetServiceId },
      });
    }
    if (rateCheck) return respond(context, 422, rateCheck.body);
  }

  if (isPreviewUpdate) {
    if (!canManageAll) {
      return respond(context, 403, { message: 'forbidden' });
    }

    let submittedCount = 0;
    try {
      submittedCount = await countSubmittedParticipantsOfLesson(client, orgId, existingInstance.id);
    } catch (submittedError) {
      return respondTrackedCalendarError({ message: 'failed_to_load_hmo_submissions', error: submittedError });
    }
    // Only another day or another service can change what the lesson costs.
    let chargeChanges = [];
    if (lessonDateChanged || serviceChanged) {
      try {
        chargeChanges = await loadLessonChargeChanges(client, orgId, {
          lesson: existingInstance,
          target: {
            datetime_start: body.datetime_start || existingInstance.datetime_start,
            duration_minutes: targetDurationMinutes,
            service_id: targetServiceId,
          },
        });
      } catch (chargeError) {
        return respondTrackedCalendarError({ message: 'failed_to_load_lesson_charges', error: chargeError });
      }
    }
    const preview = buildUpdateInstancePreview({
      existingInstance,
      submittedCount,
      chargeChanges,
      target: {
        datetimeStart: body.datetime_start || existingInstance.datetime_start,
        durationMinutes: targetDurationMinutes,
        instructorEmployeeId: targetInstructorId,
        serviceId: targetServiceId,
        status: body.status !== undefined ? body.status : (normalizeLessonInstanceStatus(existingInstance.status) || existingInstance.status || 'scheduled'),
        documentationStatus: body.documentation_status !== undefined ? body.documentation_status : existingInstance.documentation_status,
      },
      leaveConflict,
      availabilityValidation,
      durationDerivedFromService,
      serviceChanged,
      schedulingOverrideBefore,
      schedulingOverrideAfter,
    });

    return respond(context, 200, {
      action,
      instance_id: body.id,
      instance_status: normalizeLessonInstanceStatus(existingInstance.status) || existingInstance.status || 'scheduled',
      instance_version: existingInstance.version,
      preview,
    });
  }

  // Build update object (only update provided fields)
  const updateData = {};
  
  if (body.datetime_start !== undefined) updateData.datetime_start = body.datetime_start;
  if (durationDerivedFromService) updateData.duration_minutes = targetDurationMinutes;
  if (body.instructor_employee_id !== undefined) updateData.instructor_employee_id = body.instructor_employee_id;
  if (body.service_id !== undefined) updateData.service_id = body.service_id;
  if (body.status !== undefined) updateData.status = body.status;
  if (body.documentation_status !== undefined) updateData.documentation_status = body.documentation_status;
  if (body.metadata !== undefined) updateData.metadata = targetMetadata;
  updateData.updated_by = userId;
  
  updateData.updated_at = new Date().toISOString();
  const requestedCancellation = normalizeLessonInstanceStatus(updateData.status) === 'cancelled';
  const hasNonCancellationFieldUpdates = requestedCancellation && (
    body.datetime_start !== undefined
    || durationDerivedFromService
    || body.instructor_employee_id !== undefined
    || body.service_id !== undefined
    || body.metadata !== undefined
  );

  if (hasNonCancellationFieldUpdates) {
    return respond(context, 422, { message: 'cancel_instance_requires_dedicated_action' });
  }

  let cancelledParticipantIds = [];
  let cancelledParticipantAuditRows = [];
  let completedParticipantAuditRows = [];

  if (requestedCancellation) {
    // E2 (session-reports LOCKED policy): block cancelling a lesson while any of its
    // participants has a non-legacy report on file. See
    // docs/plans/session-reports/session-reports.md.
    const { data: participantIdRows, error: participantIdRowsError } = await withOrgScope(client, 'lesson_participants', orgId)
      .select('id')
      .eq('lesson_instance_id', body.id);

    if (participantIdRowsError) {
      context.log?.error?.('calendar/instances failed to load participants for session-report guard', {
        message: participantIdRowsError.message,
        instanceId: body.id,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_cancel_instance',
        error: participantIdRowsError,
      });
    }

    let blockingReportIds;
    try {
      blockingReportIds = await findBlockingReportParticipantIds(
        client,
        orgId,
        (participantIdRows || []).map((row) => row.id),
      );
    } catch (guardError) {
      context.log?.error?.('calendar/instances failed to check session-report guard', { message: guardError?.message, instanceId: body.id });
      return respondTrackedCalendarError({
        message: 'failed_to_cancel_instance',
        error: guardError,
      });
    }
    if (blockingReportIds.length) {
      return respond(context, 409, {
        message: 'report_has_documentation',
        documented_participant_ids: blockingReportIds,
      });
    }

    try {
      const cancellationResult = await cancelLessonInstanceWithParticipants(client, {
        orgId,
        instanceId: body.id,
        userId,
        expectedVersion,
        documentationStatus: updateData.documentation_status,
      });

      if (cancellationResult.outcome === 'attended_conflict') {
        return respond(context, 409, {
          message: 'instance_cancelled_has_attended_participants',
          attended_participants: cancellationResult.attendedParticipants,
        });
      }

      if (cancellationResult.outcome === 'version_conflict') {
        return respondWithVersionConflict(context, {
          resourceType: 'lesson_instance',
          resourceId: body.id,
          expectedVersion,
          currentVersion: cancellationResult.instanceVersion,
        });
      }

      if (cancellationResult.outcome === 'not_found') {
        return respond(context, 404, { message: 'instance_not_found' });
      }

      if (cancellationResult.outcome !== 'cancelled') {
        context.log?.error?.('calendar/instances received unexpected cancellation outcome', {
          outcome: cancellationResult.outcome,
          instanceId: body.id,
        });
        return respondTrackedCalendarError({
          message: 'failed_to_cancel_instance',
          error: new Error(`Unexpected cancellation outcome: ${cancellationResult.outcome || 'unknown'}`),
          metadata: { cancellation_outcome: cancellationResult.outcome || null },
        });
      }

      cancelledParticipantIds = cancellationResult.cancelledParticipantIds;
      cancelledParticipantAuditRows = normalizeParticipantAuditRows(cancellationResult.cancelledParticipantAuditRows);
    } catch (cancellationError) {
      context.log?.error?.('calendar/instances failed to cancel lesson instance atomically', {
        message: cancellationError?.message,
        instanceId: body.id,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_cancel_instance',
        error: cancellationError,
      });
    }
  }

  // Attendance status still drives the lesson instance itself, but downstream billing,
  // instructor compensation, and closure are handled by the shared workflow syncs below.
  const requestedCompletion = normalizeLessonInstanceStatus(updateData.status) === 'completed';

  if (requestedCompletion) {
    try {
      const completionResult = await completeLessonInstanceWithParticipants(client, {
        orgId,
        instanceId: body.id,
        userId,
        expectedVersion,
        documentationStatus: updateData.documentation_status,
      });

      if (completionResult.outcome === 'version_conflict') {
        return respondWithVersionConflict(context, {
          resourceType: 'lesson_instance',
          resourceId: body.id,
          expectedVersion,
          currentVersion: completionResult.instanceVersion,
        });
      }

      if (completionResult.outcome === 'not_found') {
        return respond(context, 404, { message: 'instance_not_found' });
      }

      if (completionResult.outcome !== 'completed') {
        context.log?.error?.('calendar/instances received unexpected completion outcome', {
          outcome: completionResult.outcome,
          instanceId: body.id,
        });
        return respondTrackedCalendarError({
          message: 'failed_to_complete_instance',
          error: new Error(`Unexpected completion outcome: ${completionResult.outcome || 'unknown'}`),
          metadata: { completion_outcome: completionResult.outcome || null },
        });
      }

      completedParticipantAuditRows = normalizeParticipantAuditRows(completionResult.promotedParticipantAuditRows);
    } catch (completionError) {
      context.log?.error?.('calendar/instances failed to complete lesson instance atomically', {
        message: completionError?.message,
        instanceId: body.id,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_complete_instance',
        error: completionError,
      });
    }
  }

  if (!requestedCancellation && !requestedCompletion) {
    let updateQuery = withOrgScope(client, 'lesson_instances', orgId)
      .update(updateData)
      .eq('id', body.id);

    if (expectedVersion !== null) {
      const shouldFilterByVersion = !(
        existingInstance?.legacy_null_version
        && expectedVersion === 1
      );
      if (shouldFilterByVersion) {
        updateQuery = updateQuery.eq('version', expectedVersion);
      }
    }

    const { data: updatedInstanceRow, error: updateError } = await updateQuery
      .select('id, version')
      .maybeSingle();

    if (updateError) {
      context.log?.error?.('calendar/instances failed to update instance', {
        message: updateError.message,
        code: updateError.code,
      });
      return respondTrackedCalendarError({
        message: 'failed_to_update_instance',
        error: updateError,
      });
    }

    if (!updatedInstanceRow) {
      const { error: refreshedError, result: refreshedState } = await fetchLessonMutationState(client, orgId, {
        instanceId: body.id,
      });
      if (refreshedError) {
        context.log?.error?.('calendar/instances failed to refresh instance after conflict', { message: refreshedError.message, instanceId: body.id });
        return respondTrackedCalendarError({
          message: 'failed_to_update_instance',
          error: refreshedError,
          metadata: { refresh_after_conflict: true },
        });
      }
      return respondWithVersionConflict(context, {
        resourceType: 'lesson_instance',
        resourceId: body.id,
        expectedVersion,
        currentVersion: refreshedState.instance?.version ?? null,
      });
    }
  }

  const normalizedStatus = normalizeLessonInstanceStatus(updateData.status);
  const isCancellationUpdate = normalizedStatus === 'cancelled';
  const isCompletionUpdate = normalizedStatus === 'completed';

  try {
    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail,
      userRole: role,
      actionType: isCancellationUpdate
        ? AUDIT_ACTIONS.CALENDAR_INSTANCE_CANCELLED
        : AUDIT_ACTIONS.CALENDAR_INSTANCE_UPDATED,
      actionCategory: AUDIT_CATEGORIES.CALENDAR,
      resourceType: 'lesson_instance',
      resourceId: body.id,
      details: {
        action_label_he: isCancellationUpdate ? 'בוטל שיעור' : 'עודכן שיעור',
        previous_status: existingInstance.status,
        updated_fields: Object.keys(updateData),
        datetime_start: updateData.datetime_start || null,
        duration_minutes: updateData.duration_minutes || null,
        instructor_employee_id: updateData.instructor_employee_id || null,
        service_id: updateData.service_id || null,
        status: updateData.status || null,
        ...buildSchedulingOverrideAuditDetails(targetMetadata),
      },
    });
  } catch (auditError) {
    context.log?.error?.('calendar/instances failed to write audit event (update)', {
      message: auditError?.message,
      instanceId: body?.id,
    });
  }

  try {
    await logTenantAuditEvent(client, {
      orgId,
      actorUserId: userId,
      eventType: 'calendar.instance.updated',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'lesson_instance',
      resourceId: body.id,
      details: {
        origin: 'api/calendar',
        previous_status: existingInstance.status,
        status: updateData.status || existingInstance.status,
        updated_fields: Object.keys(updateData),
        ...buildSchedulingOverrideAuditDetails(targetMetadata),
      },
    });
  } catch (auditError) {
    context.log?.warn?.('calendar/instances failed to write tenant audit event (update)', {
      message: auditError?.message,
      instanceId: body?.id,
    });
  }

  if (isCancellationUpdate && cancelledParticipantIds.length > 0) {
    try {
      for (const row of cancelledParticipantAuditRows) {
        await logTenantAuditEvent(client, {
          orgId,
          actorUserId: userId,
          eventType: 'calendar.lesson_participant.cancelled_by_instance',
          retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
          resourceType: 'lesson_participant',
          resourceId: row.participant_id,
          details: {
            origin: 'api/calendar',
            updated_fields: changedFieldNames(row.before_state, row.after_state),
            lesson_instance_id: body.id,
            cancellation_source: 'instance_cancelled',
          },
        });
      }
    } catch (participantAuditError) {
      context.log?.warn?.('calendar/instances failed to write participant cancellation audit events', {
        message: participantAuditError?.message,
        instanceId: body.id,
      });
    }
  }

  if (isCompletionUpdate && completedParticipantAuditRows.length > 0) {
    try {
      for (const row of completedParticipantAuditRows) {
        await logTenantAuditEvent(client, {
          orgId,
          actorUserId: userId,
          eventType: 'calendar.lesson_participant.attended_by_instance_completion',
          retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
          resourceType: 'lesson_participant',
          resourceId: row.participant_id,
          details: {
            origin: 'api/calendar',
            updated_fields: changedFieldNames(row.before_state, row.after_state),
            lesson_instance_id: body.id,
            completion_source: 'instance_completed',
          },
        });
      }
    } catch (participantAuditError) {
      context.log?.warn?.('calendar/instances failed to write participant completion audit events', {
        message: participantAuditError?.message,
        instanceId: body.id,
      });
    }
  }

  // A blocked live charge is shown in the lesson dialog after the save (billing-facts.js).
  let billingWarnings = [];
  try {
    billingWarnings = await loadLessonBillingWarnings(client, orgId, body.id);
  } catch (warningError) {
    context.log?.warn?.('calendar/instances failed to read the billing warnings', {
      message: warningError?.message,
      instanceId: body?.id,
    });
  }

  return respond(context, 200, {
    message: 'instance_updated_successfully',
    ...(canManageAll && billingWarnings.length > 0 ? { billing_warnings: billingWarnings } : {}),
  });
}
