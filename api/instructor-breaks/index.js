/* eslint-env node */
import { logTenantAuditEvent } from '../_shared/tenant-audit.js';
import { findIdenticalRow } from '../_shared/identical-row.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureMembership,
  isAdminOrOffice,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { attachErrorTracking, respondTrackedError } from '../_shared/error-events.js';
import { resolveActorInstructorId } from '../_shared/calendar-editing.js';
import { findLessonsUnderBreak } from '../_shared/calendar-overlap.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { isRecordInstant, localDateRangeUtc } from '../_shared/local-time.js';

const BREAK_COLUMNS = 'id, instructor_employee_id, datetime_start, duration_minutes, break_type, note, created_by, created_at, updated_at, metadata';
const VALID_BREAK_TYPES = ['break', 'meeting', 'unavailable', 'personal'];

function normalizeString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeBreakType(value) {
  const normalized = normalizeString(value).toLowerCase();
  return VALID_BREAK_TYPES.includes(normalized) ? normalized : 'break';
}

export default async function instructorBreaksHandler(context, req) {
  const env = readEnv();
  const config = readSupabaseAdminConfig(env);
  const client = createSupabaseAdminClient(config);
  attachErrorTracking(context, req, client, { metadata: { endpoint: 'instructor-breaks' } });

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authResult = await client.auth.getUser(authorization.token);
  if (authResult.error || !authResult.data?.user) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  const user = authResult.data.user;

  const orgId = resolveOrgId(req);
  if (!orgId) {
    return respond(context, 400, { message: 'missing_org_id' });
  }

  attachErrorTracking(context, req, client, { orgId, userId: user.id, metadata: { endpoint: 'instructor-breaks' } });

  let membership;
  try {
    membership = await ensureMembership(client, orgId, user.id);
  } catch (membershipError) {
    return respondTrackedError(context, req, client, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId });
  }
  if (!membership) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const method = req.method?.toUpperCase();

  // ---------------------------------------------------------------
  // GET — list breaks for a date range
  // ---------------------------------------------------------------
  if (method === 'GET') {
    const startDate = normalizeString(req.query?.start_date || '');
    const endDate = normalizeString(req.query?.end_date || '');
    const instructorId = normalizeString(req.query?.instructor_employee_id || '');

    if (!startDate || !endDate) {
      return respond(context, 400, { message: 'start_date_and_end_date_required' });
    }
    const range = localDateRangeUtc(startDate, endDate);
    if (!range) return respond(context, 400, { message: 'invalid_date' });

    let query = withOrgScope(client, 'instructor_breaks', orgId)
      .select('id, instructor_employee_id, datetime_start, duration_minutes, break_type, note, created_by, created_at, updated_at, metadata')
      .gte('datetime_start', range.startIso)
      .lt('datetime_start', range.endExclusiveIso)
      .order('datetime_start', { ascending: true });

    if (!isAdminOrOffice(membership)) {
      // An instructor reads only their own breaks, whatever was asked for.
      const { instructorId: ownId, error: ownIdError } = await resolveActorInstructorId(client, orgId, user.id);
      if (ownIdError) {
        return respondTrackedError(context, req, client, {
          status: 500, message: 'failed_to_list_instructor_breaks', orgId, userId: user.id, error: ownIdError,
        });
      }
      if (!ownId) return respond(context, 200, []);
      query = query.eq('instructor_employee_id', ownId);
    } else if (instructorId && UUID_PATTERN.test(instructorId)) {
      query = query.eq('instructor_employee_id', instructorId);
    }

    const { data, error } = await query;
    if (error) {
      return respondTrackedError(context, req, client, {
        status: 500,
        message: 'failed_to_list_instructor_breaks',
        orgId,
        userId: user.id,
        error,
        metadata: { operation: 'list' },
      });
    }

    return respond(context, 200, data);
  }

  // ---------------------------------------------------------------
  // POST — create a break (admin, owner and office)
  // ---------------------------------------------------------------
  // Who changed an instructor's breaks (90, "The audit log").
  const audit = (action, row) => logTenantAuditEvent(client, {
    orgId, actorUserId: user.id, eventType: `calendar.break.${action}`, actionCategory: 'calendar', resourceType: 'instructor', resourceId: row.instructor_employee_id,
    details: { datetime_start: row.datetime_start, duration_minutes: row.duration_minutes },
  });

  // The break is saved either way; the lessons in its time are told to the office.
  const withLessonsUnder = async (row) => {
    let lessonHours = [];
    try {
      lessonHours = await findLessonsUnderBreak(client, orgId, row);
    } catch (overlapError) {
      context.log?.warn?.('instructor-breaks failed to read the lessons under the break', { message: overlapError?.message });
    }
    return { ...row, overlapping_lesson_hours: lessonHours };
  };

  if (method === 'POST') {
    if (!isAdminOrOffice(membership)) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const body = await parseRequestBody(req);
    const instructorEmployeeId = normalizeString(body?.instructor_employee_id || '');
    const datetimeStart = normalizeString(body?.datetime_start || '');
    const durationMinutes = Number(body?.duration_minutes);
    const breakType = normalizeBreakType(body?.break_type);
    const note = normalizeString(body?.note || '') || null;

    if (!UUID_PATTERN.test(instructorEmployeeId)) {
      return respond(context, 400, { message: 'invalid_instructor_employee_id' });
    }
    if (!datetimeStart) {
      return respond(context, 400, { message: 'datetime_start_required' });
    }
    if (!isRecordInstant(datetimeStart)) {
      return respond(context, 400, { message: 'invalid_datetime_start' });
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 720) {
      return respond(context, 400, { message: 'invalid_duration_minutes' });
    }

    const values = {
      instructor_employee_id: instructorEmployeeId,
      datetime_start: datetimeStart,
      duration_minutes: durationMinutes,
      break_type: breakType,
      note,
    };
    try {
      if (!await rowExistsInOrg(client, 'Employees', orgId, instructorEmployeeId)) {
        return respond(context, 404, { message: 'instructor_not_found' });
      }
      const saved = await findIdenticalRow(client, orgId, 'instructor_breaks', values, BREAK_COLUMNS);
      if (saved) return respond(context, 200, await withLessonsUnder(saved));
    } catch (lookupError) {
      return respondTrackedError(context, req, client, {
        status: 500, message: 'failed_to_create_instructor_break', orgId, userId: user.id, error: lookupError,
      });
    }

    const { data, error } = await withOrgScope(client, 'instructor_breaks', orgId)
      .insert({ org_id: orgId, ...values, created_by: user.id })
      .select(BREAK_COLUMNS)
      .single();

    if (error) {
      return respondTrackedError(context, req, client, {
        status: 500,
        message: 'failed_to_create_instructor_break',
        orgId,
        userId: user.id,
        error,
        metadata: { operation: 'create' },
      });
    }

    await audit('created', data);
    return respond(context, 201, await withLessonsUnder(data));
  }

  // ---------------------------------------------------------------
  // PUT — update a break (admin, owner and office)
  // ---------------------------------------------------------------
  if (method === 'PUT') {
    if (!isAdminOrOffice(membership)) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const body = await parseRequestBody(req);
    const breakId = normalizeString(body?.id || req.params?.id || '');

    if (!UUID_PATTERN.test(breakId)) {
      return respond(context, 400, { message: 'invalid_break_id' });
    }

    const updates = {};
    if (body?.datetime_start != null) {
      const datetimeStart = normalizeString(body.datetime_start);
      if (!datetimeStart) return respond(context, 400, { message: 'datetime_start_required' });
      if (!isRecordInstant(datetimeStart)) return respond(context, 400, { message: 'invalid_datetime_start' });
      updates.datetime_start = datetimeStart;
    }
    if (body?.duration_minutes != null) {
      const durationMinutes = Number(body.duration_minutes);
      if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 720) {
        return respond(context, 400, { message: 'invalid_duration_minutes' });
      }
      updates.duration_minutes = durationMinutes;
    }
    if (body?.break_type != null) {
      updates.break_type = normalizeBreakType(body.break_type);
    }
    if ('note' in body) {
      updates.note = normalizeString(body.note || '') || null;
    }
    if (body?.metadata != null && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
      updates.metadata = body.metadata;
    }

    if (Object.keys(updates).length === 0) {
      return respond(context, 400, { message: 'no_fields_to_update' });
    }

    updates.updated_at = new Date().toISOString();

    const { data, error } = await withOrgScope(client, 'instructor_breaks', orgId)
      .update(updates)
      .eq('id', breakId)
      .select('id, instructor_employee_id, datetime_start, duration_minutes, break_type, note, created_by, created_at, updated_at, metadata')
      .maybeSingle();

    if (error) {
      return respondTrackedError(context, req, client, {
        status: 500,
        message: 'failed_to_update_instructor_break',
        orgId,
        userId: user.id,
        error,
        metadata: { operation: 'update', breakId },
      });
    }
    if (!data) {
      return respond(context, 404, { message: 'break_not_found' });
    }

    await audit('updated', data);
    return respond(context, 200, await withLessonsUnder(data));
  }

  // ---------------------------------------------------------------
  // DELETE — hard delete a break (admin, owner and office)
  // ---------------------------------------------------------------
  if (method === 'DELETE') {
    if (!isAdminOrOffice(membership)) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const breakId = normalizeString(req.query?.id || req.params?.id || '');
    if (!UUID_PATTERN.test(breakId)) {
      return respond(context, 400, { message: 'invalid_break_id' });
    }

    const { data, error } = await withOrgScope(client, 'instructor_breaks', orgId)
      .delete()
      .eq('id', breakId)
      .select('instructor_employee_id, datetime_start, duration_minutes')
      .maybeSingle();

    if (error) {
      return respondTrackedError(context, req, client, {
        status: 500,
        message: 'failed_to_delete_instructor_break',
        orgId,
        userId: user.id,
        error,
        metadata: { operation: 'delete', breakId },
      });
    }

    if (data) await audit('removed', data);
    return respond(context, 204, null);
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}
