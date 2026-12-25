/* eslint-env node */
import { resolveBearerAuthorization } from '../_shared/http.js';
import { withoutLessonMoney } from '../_shared/member-view.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { logTenantAuditEvent, TENANT_AUDIT_RETENTION } from '../_shared/tenant-audit.js';
import { enrichLessonInstancesWithHmoCoverage } from '../_shared/calendar-hmo-coverage.js';
import {
  fetchLessonMutationState,
  normalizeEntityVersion,
  normalizeUuid,
  resolveActorInstructorId,
  parseExpectedVersion,
  respondWithVersionConflict,
} from '../_shared/calendar-editing.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { localDateKey, localDateRangeUtc } from '../_shared/local-time.js';
import { checkRequestedLessonStart } from '../_shared/clock-change-rules.js';
import {
  ACTIVE_LESSON_INSTANCE_STATUSES,
} from '../_shared/lesson-instance-status.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { buildLessonHistoryEvents, collectLessonHistoryReferenceIds } from '../_shared/lesson-history.js';
import { checkInstructorRateForLesson } from '../_shared/employee-finance.js';
import { createActorClient } from '../_shared/history-actor.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { clientStatusOnDate, loadClientStatusRowsForProfile } from '../_shared/client-status.js';
import {
  createLessonWithParticipants,
  lessonCreateRefusal,
  readLessonCreateOptions,
  resolveLessonParticipants,
} from '../_shared/lesson-create.js';

function respondLessonInstanceError(context, status, message, error, metadata = {}) {
  return respondTracked(context, status, { message }, undefined, {
    error,
    metadata,
  });
}

function isIsoDate(value) {
  if (typeof value !== 'string') return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function buildUtcRange(dateString) {
  const range = localDateRangeUtc(dateString, dateString);
  if (!range?.startIso || !range?.endExclusiveIso) {
    return null;
  }
  return {
    start: range.startIso,
    end: range.endExclusiveIso,
  };
}

function getLessonInstanceId(context, req, body) {
  const candidate =
    normalizeString(context?.bindingData?.lessonInstanceId) ||
    normalizeString(body?.lesson_instance_id) ||
    normalizeString(body?.lessonInstanceId) ||
    normalizeString(body?.id);

  return normalizeUuid(candidate);
}

function buildInstanceSelect(options = {}) {
  const participantsJoin = options.participantsJoin || 'lesson_participants';

  return [
    'id',
    'template_id',
    'applied_override_id',
    'datetime_start',
    'duration_minutes',
    'instructor_employee_id',
    'service_id',
    'status',
    'documentation_status',
    'created_source',
    'created_at',
    'updated_at',
    'version',
    'created_by',
    'updated_by',
    'metadata',
    'instructor:Employees(id, first_name, middle_name, last_name)',
    'service:Services(id, name, color, duration_minutes)',
    `participants:${participantsJoin}(id, client_profile_id, student_id, participant_status, version, reminder_sent, reminder_seen, documented_at, attendance_confirmed_at, metadata, student:students(id, client_profile_id), client_profile:client_profiles(id, first_name, middle_name, last_name))`,
  ].join(',');
}

function normalizeParticipantPerson(participant) {
  if (!participant || typeof participant !== 'object') {
    return participant;
  }

  const clientProfile = participant.client_profile || null;
  return {
    ...participant,
    student: participant.student
      ? {
          id: participant.student.id,
          client_profile_id: participant.student.client_profile_id || participant.client_profile_id || clientProfile?.id || null,
          first_name: clientProfile?.first_name || '',
          middle_name: clientProfile?.middle_name || null,
          last_name: clientProfile?.last_name || '',
        }
      : null,
    client_profile: clientProfile,
  };
}

function normalizeLessonInstanceRecord(instance) {
  if (!instance || typeof instance !== 'object') {
    return instance;
  }

  const normalizedStatus = String(instance.status || '').trim().toLowerCase();
  const resolvedStatus = normalizedStatus === 'cancelled_student' || normalizedStatus === 'cancelled_clinic' || normalizedStatus === 'no_show'
    ? 'cancelled'
    : normalizedStatus;

  return {
    ...instance,
    status: resolvedStatus || instance.status,
    participants: Array.isArray(instance.participants)
      ? instance.participants.map(normalizeParticipantPerson)
      : [],
  };
}

async function enrichLessonInstanceRecordsForResponse(client, orgId, records = []) {
  const normalizedRecords = (Array.isArray(records) ? records : [records])
    .filter(Boolean)
    .map(normalizeLessonInstanceRecord);

  if (normalizedRecords.length === 0) {
    return [];
  }

  const coverageEnriched = await enrichLessonInstancesWithHmoCoverage(client, orgId, normalizedRecords);
  return coverageEnriched.map((record) => (
    record?.version !== undefined
      ? { ...record, version: normalizeEntityVersion(record.version) }
      : record
  ));
}

async function loadInstanceForResponse(client, orgId, instanceId) {
  const { data, error } = await withOrgScope(client, 'lesson_instances', orgId)
    .select(buildInstanceSelect())
    .eq('id', instanceId)
    .single();
  if (error) throw error;
  const [enriched] = await enrichLessonInstanceRecordsForResponse(client, orgId, data);
  return enriched || data;
}

const LESSON_HISTORY_ROW_LIMIT = 500;
const LESSON_HISTORY_COLUMNS = 'id, entity_table, entity_id, operation, changed_fields, old_values, new_values, changed_by, changed_by_system, request_id, changed_at';

function uniqueUuids(values = []) {
  return [...new Set(values.map((value) => normalizeUuid(value)).filter(Boolean))];
}

function buildPersonNameMap(rows) {
  const names = new Map();
  for (const row of rows || []) {
    const name = [row?.first_name, row?.last_name].map((part) => normalizeString(part)).filter(Boolean).join(' ');
    if (row?.id && name) names.set(String(row.id), name);
  }
  return names;
}

// Lesson history for the dialog history tab: the lesson's history_log rows and those of the
// participants whose related_ids name it, mapped to typed Hebrew events by lesson-history.js.
async function loadLessonHistoryEvents(client, orgId, instance, log) {
  const historyQuery = () => withOrgScope(client, 'history_log', orgId).select(LESSON_HISTORY_COLUMNS);
  const [lessonRows, participantRows] = await Promise.all([
    historyQuery()
      .eq('entity_table', 'lesson_instances')
      .eq('entity_id', instance.id)
      .order('changed_at', { ascending: false })
      .limit(LESSON_HISTORY_ROW_LIMIT),
    historyQuery()
      .eq('entity_table', 'lesson_participants')
      .contains('related_ids', [instance.id])
      .order('changed_at', { ascending: false })
      .limit(LESSON_HISTORY_ROW_LIMIT),
  ]);
  const failed = [lessonRows, participantRows].find((result) => result?.error);
  if (failed) {
    throw failed.error;
  }

  const historyRows = [...(lessonRows.data || []), ...(participantRows.data || [])];
  const { instructorIds, serviceIds, clientProfileIds, actorIds } = collectLessonHistoryReferenceIds({ historyRows });

  // A client cancellation that touched several lessons in one request gets the bulk note.
  const bulkRequestIds = [...new Set(historyRows
    .filter((row) => row?.entity_table === 'lesson_participants' && row?.new_values?.participant_status === 'cancelled_student')
    .map((row) => normalizeString(row?.request_id))
    .filter(Boolean))];

  // Display names are best-effort: a failed lookup falls back to generic labels.
  const [employeesResult, servicesResult, profilesResult, clientsResult, requestRowsResult] = await Promise.all([
    selectInChunks(() => withOrgScope(client, 'Employees', orgId).select('id, first_name, last_name'), 'id', uniqueUuids(instructorIds)),
    selectInChunks(() => withOrgScope(client, 'Services', orgId).select('id, name'), 'id', uniqueUuids(serviceIds)),
    selectInChunks(() => client.from('profiles').select('id, first_name, last_name'), 'id', uniqueUuids([...actorIds, instance.created_by])),
    selectInChunks(() => withOrgScope(client, 'client_profiles', orgId).select('id, first_name, last_name'), 'id', uniqueUuids(clientProfileIds)),
    selectInChunks(() => withOrgScope(client, 'history_log', orgId).select('request_id, new_values').eq('entity_table', 'lesson_participants'), 'request_id', bulkRequestIds),
  ]);
  for (const [lookup, result] of [['employees', employeesResult], ['services', servicesResult], ['profiles', profilesResult], ['clients', clientsResult], ['requests', requestRowsResult]]) {
    if (result?.error) {
      log?.warn?.('lesson-instances history lookup failed', { lookup, message: result.error.message });
    }
  }

  const serviceNames = new Map();
  for (const row of servicesResult.data || []) {
    const name = normalizeString(row?.name);
    if (row?.id && name) serviceNames.set(String(row.id), name);
  }

  const lessonsOfRequest = new Map();
  for (const row of requestRowsResult.data || []) {
    const requestId = normalizeString(row?.request_id);
    const lessonId = normalizeString(row?.new_values?.lesson_instance_id);
    if (!requestId || !lessonId) continue;
    if (!lessonsOfRequest.has(requestId)) lessonsOfRequest.set(requestId, new Set());
    lessonsOfRequest.get(requestId).add(lessonId);
  }

  return buildLessonHistoryEvents({
    instance,
    participants: instance.participants,
    historyRows,
    actorNamesByUserId: buildPersonNameMap(profilesResult.data),
    instructorNamesById: buildPersonNameMap(employeesResult.data),
    serviceNamesById: serviceNames,
    clientNamesById: buildPersonNameMap(clientsResult.data),
    lessonsByRequest: new Map([...lessonsOfRequest].map(([requestId, lessons]) => [requestId, lessons.size])),
  });
}

/** What each refusal of remove_lesson_participant is called in the answer. */
const REMOVAL_REFUSALS = ['participant_marked', 'participant_has_report', 'participant_sent_to_fund', 'last_participant'];

async function removeParticipant(context, supabase, { orgId, userId, body }) {
  const instanceId = normalizeUuid(body?.instance_id);
  const participantId = normalizeUuid(body?.participant_id);
  if (!instanceId || !participantId) return respond(context, 400, { message: 'missing_participant_id' });
  const expectedVersion = parseExpectedVersion(body?.expected_version);

  const { data: result, error } = await supabase.rpc('remove_lesson_participant', {
    p_org_id: orgId,
    p_instance_id: instanceId,
    p_participant_id: participantId,
    p_expected_version: expectedVersion,
    p_actor_user_id: userId,
  });
  if (error) {
    return respondLessonInstanceError(context, 500, 'failed_to_remove_participant', error, {
      action: 'remove_participant',
      lesson_instance_id: instanceId,
      lesson_participant_id: participantId,
    });
  }
  if (result?.outcome === 'version_conflict') {
    return respondWithVersionConflict(context, {
      resourceType: 'lesson_participant',
      resourceId: participantId,
      expectedVersion,
      currentVersion: result.current_version,
    });
  }
  if (REMOVAL_REFUSALS.includes(result?.outcome)) return respond(context, 409, { message: result.outcome });
  if (result?.outcome !== 'removed') return respond(context, 404, { message: 'participant_not_found' });

  try {
    await logTenantAuditEvent(supabase, {
      orgId,
      actorUserId: userId,
      eventType: 'calendar.lesson_participant.removed',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'lesson_participant',
      resourceId: participantId,
      details: {
        origin: 'api/lesson-instances',
        action: 'remove-participant',
        lesson_instance_id: instanceId,
        client_profile_id: result.participant.client_profile_id,
        student_id: result.participant.student_id,
        lesson_status: result.lesson_status,
      },
    });
  } catch (auditError) {
    context.log?.warn?.('lesson-instances failed to write audit (remove-participant)', { message: auditError?.message });
  }

  try {
    return respond(context, 200, await loadInstanceForResponse(supabase, orgId, instanceId));
  } catch (refreshError) {
    return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instance', refreshError, {
      action: 'refresh_after_remove_participant',
      lesson_instance_id: instanceId,
    });
  }
}

export default async function lessonInstances(context, req) {
  const method = String(req.method || 'GET').toUpperCase();

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('lesson-instances missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authClient = createSupabaseAdminClient(adminConfig, {
    global: { headers: { 'Cache-Control': 'no-store' } },
  });

  let authResult;
  try {
    authResult = await authClient.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('lesson-instances failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  // Writes carry the user to history_log (api/_shared/history-actor.js).
  const supabase = createActorClient(adminConfig, { userId, requestId: context.invocationId }, {
    global: { headers: { 'Cache-Control': 'no-store' } },
  });
  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  attachErrorTracking(context, req, supabase, {
    orgId,
    userId,
    metadata: { endpoint: 'lesson-instances' },
  });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('lesson-instances failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondLessonInstanceError(context, 500, 'failed_to_verify_membership', membershipError, {
      action: 'verify_membership',
    });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const canManageAll = isAdminOrOffice(role);
  let actorInstructorId = '';


  if (!canManageAll) {
    const { instructorId, error: instructorError } = await resolveActorInstructorId(supabase, orgId, userId);
    if (instructorError) {
      context.log?.error?.('lesson-instances failed to resolve actor instructor', { message: instructorError.message, userId });
      return respondLessonInstanceError(context, 500, 'failed_to_resolve_actor_instructor', instructorError, {
        action: 'resolve_actor_instructor',
      });
    }
    actorInstructorId = instructorId;
  }

  if (method === 'GET') {
    const lessonInstanceId = getLessonInstanceId(context, req, body);
    const date = normalizeString(req?.query?.date || body?.date);
    const requestedInstructorId = normalizeUuid(req?.query?.instructor_id || req?.query?.instructorId);
    const requestedStudentId = normalizeUuid(req?.query?.student_id || req?.query?.studentId);
    const requestedClientProfileId = normalizeUuid(req?.query?.client_profile_id || req?.query?.clientProfileId);
    const requestedView = String(req?.query?.view || '').trim().toLowerCase();

    if (lessonInstanceId && requestedView === 'history') {
      if (!canManageAll) {
        return respond(context, 403, { message: 'forbidden' });
      }

      const { data: historyInstance, error: historyInstanceError } = await withOrgScope(supabase, 'lesson_instances', orgId)
        .select(buildInstanceSelect())
        .eq('id', lessonInstanceId)
        .maybeSingle();
      if (historyInstanceError) {
        context.log?.error?.('lesson-instances failed to fetch lesson for history', { message: historyInstanceError.message, lessonInstanceId });
        return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_history', historyInstanceError, {
          action: 'load_lesson_history',
          lesson_instance_id: lessonInstanceId,
        });
      }
      if (!historyInstance) {
        return respond(context, 404, { message: 'lesson_instance_not_found' });
      }

      try {
        const events = await loadLessonHistoryEvents(supabase, orgId, normalizeLessonInstanceRecord(historyInstance), context.log);
        return respond(context, 200, { events });
      } catch (historyError) {
        context.log?.error?.('lesson-instances failed to build lesson history', { message: historyError?.message, lessonInstanceId });
        return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_history', historyError, {
          action: 'build_lesson_history',
          lesson_instance_id: lessonInstanceId,
        });
      }
    }

    if (lessonInstanceId) {
      let builder = withOrgScope(supabase, 'lesson_instances', orgId)
        .select(buildInstanceSelect())
        .eq('id', lessonInstanceId);

      if (!canManageAll) {
        if (!actorInstructorId) {
          return respond(context, 404, { message: 'lesson_instance_not_found' });
        }
        builder = builder.eq('instructor_employee_id', actorInstructorId);
      }

      const { data, error } = await builder.maybeSingle();
      if (error) {
        context.log?.error?.('lesson-instances failed to fetch lesson instance', { message: error.message, lessonInstanceId });
        return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instance', error, {
          action: 'load_lesson_instance',
          lesson_instance_id: lessonInstanceId,
        });
      }
      if (!data) {
        return respond(context, 404, { message: 'lesson_instance_not_found' });
      }

      try {
        const [enriched] = await enrichLessonInstanceRecordsForResponse(supabase, orgId, data);
        return respond(context, 200, canManageAll ? (enriched || data) : withoutLessonMoney(enriched || data));
      } catch (enrichError) {
        context.log?.error?.('lesson-instances failed to enrich lesson instance', {
          message: enrichError?.message,
          lessonInstanceId,
        });
        return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instance', enrichError, {
          action: 'enrich_lesson_instance',
          lesson_instance_id: lessonInstanceId,
        });
      }
    }

    if (!date || !isIsoDate(date)) {
      return respond(context, 400, { message: 'invalid_date' });
    }

    const range = buildUtcRange(date);
    if (!range) {
      return respond(context, 400, { message: 'invalid_date' });
    }

    const selectClause = requestedStudentId || requestedClientProfileId
      ? buildInstanceSelect({ participantsJoin: 'lesson_participants!inner' })
      : buildInstanceSelect();

    let builder = withOrgScope(supabase, 'lesson_instances', orgId)
      .select(selectClause)
      .gte('datetime_start', range.start)
      .lt('datetime_start', range.end)
      .order('datetime_start', { ascending: true });

    if (!canManageAll) {
      if (!actorInstructorId) {
        return respond(context, 200, []);
      }
      builder = builder.eq('instructor_employee_id', actorInstructorId);
    } else if (requestedInstructorId) {
      builder = builder.eq('instructor_employee_id', requestedInstructorId);
    }

    if (requestedStudentId) {
      builder = builder.eq('participants.student_id', requestedStudentId);
    }
    if (requestedClientProfileId) {
      builder = builder.eq('participants.client_profile_id', requestedClientProfileId);
    }

    const { data, error } = await builder;
    if (error) {
      context.log?.error?.('lesson-instances failed to fetch schedule', { message: error.message });
      return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instances', error, {
        action: 'load_lesson_instances',
        date,
        instructor_id: requestedInstructorId || null,
        student_id: requestedStudentId || null,
        client_profile_id: requestedClientProfileId || null,
      });
    }

    try {
      const enrichedData = await enrichLessonInstanceRecordsForResponse(supabase, orgId, data || []);
      return respond(context, 200, canManageAll ? enrichedData : enrichedData.map(withoutLessonMoney));
    } catch (enrichError) {
      context.log?.error?.('lesson-instances failed to enrich schedule', { message: enrichError?.message, date });
      return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instances', enrichError, {
        action: 'enrich_lesson_instances',
        date,
      });
    }
  }

  if (method === 'POST') {
    if (!canManageAll) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const datetimeStart = normalizeString(body?.datetime_start || body?.datetimeStart);
    const durationMinutes = Number(body?.duration_minutes ?? body?.durationMinutes);
    const instructorEmployeeId = normalizeUuid(body?.instructor_employee_id || body?.instructorEmployeeId);
    const serviceId = normalizeUuid(body?.service_id || body?.serviceId);
    const studentIds = Array.isArray(body?.student_ids)
      ? body.student_ids
      : Array.isArray(body?.studentIds)
        ? body.studentIds
        : [];
    const clientProfileIds = Array.isArray(body?.client_profile_ids)
      ? body.client_profile_ids
      : Array.isArray(body?.clientProfileIds)
        ? body.clientProfileIds
        : [];

    if (!datetimeStart || Number.isNaN(Date.parse(datetimeStart))) {
      return respond(context, 400, { message: 'invalid_datetime_start' });
    }

    // A start inside the hour the clock skips (spring forward) does not exist.
    const clockChangeRefusal = checkRequestedLessonStart(body);
    if (clockChangeRefusal) return respond(context, 422, clockChangeRefusal);

    if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
      return respond(context, 400, { message: 'invalid_duration_minutes' });
    }

    if (!instructorEmployeeId) {
      return respond(context, 400, { message: 'invalid_instructor_employee_id' });
    }

    if (!serviceId) {
      return respond(context, 400, { message: 'invalid_service_id' });
    }

    const createOptions = readLessonCreateOptions(body);
    if (createOptions.refusal) return respond(context, 400, createOptions.refusal);

    let participants;
    try {
      const [instructorExists, serviceExists, resolved] = await Promise.all([
        rowExistsInOrg(supabase, 'Employees', orgId, instructorEmployeeId),
        rowExistsInOrg(supabase, 'Services', orgId, serviceId),
        resolveLessonParticipants(supabase, orgId, { studentIds, clientProfileIds }),
      ]);
      if (!instructorExists) return respond(context, 400, { message: 'invalid_instructor_employee_id' });
      if (!serviceExists) return respond(context, 400, { message: 'invalid_service_id' });
      if (resolved.refusal) return respond(context, 400, resolved.refusal);
      participants = resolved.participants;
    } catch (validationError) {
      return respondLessonInstanceError(context, 500, 'failed_to_validate_participants', validationError, {
        action: 'validate_lesson_references',
      });
    }

    // A person choosing an instructor, service and date must choose one that pays.
    const rateCheck = await checkInstructorRateForLesson(supabase, {
      orgId,
      instructorEmployeeId,
      serviceId,
      lessonDate: datetimeStart,
    }, context);
    if (rateCheck?.error) {
      return respondLessonInstanceError(context, 500, rateCheck.body.message, rateCheck.error, {
        action: 'validate_instructor_rate',
        instructor_employee_id: instructorEmployeeId,
        service_id: serviceId,
      });
    }
    if (rateCheck) return respond(context, 422, rateCheck.body);

    let saved;
    try {
      saved = await createLessonWithParticipants(supabase, orgId, {
        lesson: {
          datetime_start: datetimeStart,
          duration_minutes: durationMinutes,
          instructor_employee_id: instructorEmployeeId,
          service_id: serviceId,
        },
        participants,
        idempotencyKey: createOptions.idempotencyKey,
        acknowledgedInstanceIds: createOptions.acknowledgedInstanceIds,
        userId,
      });
    } catch (createError) {
      context.log?.error?.('lesson-instances failed to create instance', { message: createError?.message });
      return respondLessonInstanceError(context, 500, 'failed_to_create_lesson_instance', createError, {
        action: 'create_lesson_instance',
        instructor_employee_id: instructorEmployeeId,
        service_id: serviceId,
      });
    }
    if (saved.refusal) return respond(context, 409, saved.refusal);

    if (saved.created) {
      try {
        await logTenantAuditEvent(supabase, {
          orgId,
          actorUserId: userId,
          eventType: 'calendar.lesson_instance.created',
          retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
          resourceType: 'lesson_instance',
          resourceId: saved.lesson.id,
          details: {
            origin: 'api/lesson-instances',
            action: 'create',
          },
        });
      } catch (auditError) {
        context.log?.warn?.('lesson-instances failed to write tenant audit (create)', { message: auditError?.message, lessonInstanceId: saved.lesson.id });
      }
    }

    const createdStatus = saved.created ? 201 : 200;
    try {
      return respond(context, createdStatus, await loadInstanceForResponse(supabase, orgId, saved.lesson.id));
    } catch (loadError) {
      // The lesson is saved: an error here would make the caller create it again.
      context.log?.error?.('lesson-instances failed to load created instance after successful write', {
        message: loadError?.message,
        lessonInstanceId: saved.lesson.id,
      });
      return respond(context, createdStatus, normalizeLessonInstanceRecord(saved.lesson));
    }
  }

  // PATCH: add a student to a scheduled lesson, or take out one who was added by mistake (admin and office)
  if (method === 'PATCH') {
    if (!canManageAll) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const action = normalizeString(body?.action);
    if (action === 'remove-participant') {
      return removeParticipant(context, supabase, { orgId, userId, body });
    }
    if (action !== 'add-participant') {
      return respond(context, 400, { message: 'invalid_action' });
    }

    const instanceId = normalizeUuid(body?.instance_id || body?.instanceId);
    const studentId = normalizeUuid(body?.student_id || body?.studentId);
    const clientProfileId = normalizeUuid(body?.client_profile_id || body?.clientProfileId);

    if (!instanceId) return respond(context, 400, { message: 'missing_instance_id' });
    if (!studentId && !clientProfileId) return respond(context, 400, { message: 'missing_client_profile_or_student_id' });

    const { error: addStateError, result: addMutationState } = await fetchLessonMutationState(supabase, orgId, { instanceId });
    if (addStateError) {
      context.log?.error?.('lesson-instances add-participant failed to load state', { message: addStateError.message });
      return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instance', addStateError, {
        action: 'load_add_participant_state',
        lesson_instance_id: instanceId,
      });
    }
    if (!addMutationState.instance) return respond(context, 404, { message: 'lesson_instance_not_found' });
    if (addMutationState.instance.status !== 'scheduled') {
      return respond(context, 422, { message: 'instance_not_scheduled' });
    }


    // The student and the client are of this org, and are the same person when both are sent.
    let resolvedStudentId;
    let resolvedClientProfileId;
    try {
      const resolved = await resolveLessonParticipants(supabase, orgId, {
        studentIds: [studentId],
        clientProfileIds: [clientProfileId],
      });
      if (resolved.refusal) return respond(context, 400, resolved.refusal);
      if (resolved.participants.length !== 1) {
        return respond(context, 400, { message: 'student_client_profile_mismatch' });
      }
      [{ student_id: resolvedStudentId, client_profile_id: resolvedClientProfileId }] = resolved.participants;

      const statusRows = await loadClientStatusRowsForProfile(supabase, orgId, resolvedClientProfileId);
      if (clientStatusOnDate(statusRows, localDateKey(addMutationState.instance.datetime_start)) === 'inactive') {
        return respond(context, 409, lessonCreateRefusal({ outcome: 'suspended', clients: [] }));
      }
    } catch (resolveError) {
      return respondLessonInstanceError(context, 500, 'failed_to_validate_participants', resolveError, {
        action: 'validate_added_participant',
        lesson_instance_id: instanceId,
      });
    }

    // Capacity check: cancelled/absent participants do not count toward max_students
    const [{ data: activeParticipants, error: countError }, { data: capability, error: capabilityError }] = await Promise.all([
      withOrgScope(supabase, 'lesson_participants', orgId)
        .select('id')
        .eq('lesson_instance_id', instanceId)
        .in('participant_status', ['scheduled', 'attended']),
      withOrgScope(supabase, 'instructor_service_capabilities', orgId)
        .select('max_students')
        .eq('employee_id', addMutationState.instance.instructor_employee_id)
        .eq('service_id', addMutationState.instance.service_id)
        .maybeSingle(),
    ]);

    const capacityError = countError || capabilityError;
    if (capacityError) {
      context.log?.error?.('lesson-instances add-participant capacity check failed', { message: capacityError.message });
      return respondLessonInstanceError(context, 500, 'failed_to_check_capacity', capacityError, {
        action: 'check_add_participant_capacity',
        lesson_instance_id: instanceId,
      });
    }

    if (capability?.max_students) {
      const activeCount = (activeParticipants ?? []).length;
      if (activeCount >= capability.max_students) {
        return respond(context, 422, {
          message: 'capacity_exceeded',
          current_count: activeCount,
          max_capacity: capability.max_students,
        });
      }
    }

    const { data: newParticipant, error: insertError } = await withOrgScope(supabase, 'lesson_participants', orgId)
      .insert({
        lesson_instance_id: instanceId,
        client_profile_id: resolvedClientProfileId,
        student_id: resolvedStudentId || null,
        participant_status: 'scheduled',
      })
      .select('id')
      .single();

    if (insertError) {
      if (insertError.code === '23505') return respond(context, 409, { message: 'participant_already_exists' });
      context.log?.error?.('lesson-instances add-participant failed', { message: insertError.message });
      return respondLessonInstanceError(context, 500, 'failed_to_add_participant', insertError, {
        action: 'add_participant',
        lesson_instance_id: instanceId,
        student_id: resolvedStudentId || null,
        client_profile_id: resolvedClientProfileId,
      });
    }

    try {
      await logTenantAuditEvent(supabase, {
        orgId,
        actorUserId: userId,
        eventType: 'calendar.lesson_participant.added',
        retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
        resourceType: 'lesson_participant',
        resourceId: newParticipant.id,
        details: {
          origin: 'api/lesson-instances',
          action: 'add-participant',
          lesson_instance_id: instanceId,
          client_profile_id: resolvedClientProfileId,
          student_id: resolvedStudentId || null,
          participant_status: 'scheduled',
        },
      });
    } catch (auditError) {
      context.log?.warn?.('lesson-instances failed to write audit (add-participant)', { message: auditError?.message });
    }

    try {
      return respond(context, 200, await loadInstanceForResponse(supabase, orgId, instanceId));
    } catch (refreshError) {
      return respondLessonInstanceError(context, 500, 'failed_to_load_lesson_instance', refreshError, {
        action: 'refresh_after_add_participant',
        lesson_instance_id: instanceId,
      });
    }
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}
