/* eslint-env node */
import crypto from 'node:crypto';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
  withUserMessage,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import { dayTokenForDate, normalizeDayToken } from '../_shared/day-of-week.js';
import { breakTemplateMatchesDate, normalizeBreakTemplateTime } from '../_shared/break-template-schedule.js';
import { addDays, enumerateDateKeys, isRecordDateKey, localDateKey, localDateRangeUtc, localDateTimeToUtc, localTime, weekdayOfDateKey } from '../_shared/local-time.js';
import { chunkArray, readAllPages, selectInChunks } from '../_shared/query-chunks.js';
import {
  describeLessonStartClockChange,
  GENERATION_SKIPPED_BY_CLOCK_CHANGE_TYPE,
} from '../_shared/clock-change-rules.js';
import { loadHmoAuthorizations } from '../_shared/hmo.js';
import { decideAuthorizationCoverage, loadAuthorizationCommittedLessons } from '../_shared/calendar-hmo-coverage.js';
import { buildCoverageWarningFromDecision } from './hmo-warning.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { clientStatusOnDate, loadClientStatusRows } from '../_shared/client-status.js';
import { createActorClient } from '../_shared/history-actor.js';
import { fetchApprovedLeaveDaysOf, isHalfDayLeaveRow } from '../_shared/employee-finance.js';


const MAX_BODY_BYTES = 128 * 1024;
const MAX_GENERATION_DAYS = 31;
const PAGE_SIZE = 1000;
// One request to create_generated_lessons has to end well inside the database's statement limit (8s).
const LESSONS_PER_REQUEST = 100;

const APPLY_ERROR_MESSAGES = {
  instance_insert_failed: 'השיעור לא נוצר בגלל תקלה. אפשר לנסות שוב.',
  participant_insert_failed: 'שיבוץ המשתתפים נכשל, ולכן השיעור לא נוצר. אפשר לנסות שוב.',
  plan_changed: 'השיעור הקבוע או היומן השתנו בזמן היצירה, ולכן השיעור לא נוצר. אפשר לנסות שוב.',
  break_insert_failed: 'ההפסקות הקבועות לא נוצרו בגלל תקלה. אפשר להריץ את היצירה שוב.',
};

function enumerateDates(startDate, endDate) {
  return enumerateDateKeys(startDate, endDate);
}

function normalizeTimeHms(timeValue) {
  const raw = normalizeString(timeValue);
  if (!raw) return '';

  const match = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return '';

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);

  if (
    !Number.isInteger(hour)
    || !Number.isInteger(minute)
    || !Number.isInteger(second)
    || hour < 0
    || hour > 23
    || minute < 0
    || minute > 59
    || second < 0
    || second > 59
  ) {
    return '';
  }

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
}

// The lesson's local 'HH:MM:SS' start in the org's zone (datetime_start is a UTC instant).
function extractTimePart(dateTimeValue) {
  const time = localTime(dateTimeValue);
  return time ? `${time}:00` : '';
}

/** The Sunday that starts the week of a date. */
function weekStartOf(dateKey) {
  return addDays(dateKey, -weekdayOfDateKey(dateKey));
}

/**
 * A weekly template has one lesson (or one break) a week. The week is that of the date the template
 * put it on (template_occurrence_date), which stays when the lesson moves; a row with no such date
 * counts in the week of its own date.
 */
function templateWeekKey(templateId, row) {
  const date = normalizeString(row?.template_occurrence_date) || localDateKey(row?.datetime_start);
  return templateId && date ? `${templateId}|${weekStartOf(date)}` : '';
}

function overlaps(startA, endA, startB, endB) {
  return startA < endB && endA > startB;
}

/** Client status rows grouped by client profile id, for clientStatusOnDate on each date. */
function groupStatusRowsByProfile(rows) {
  const byProfile = new Map();
  for (const row of rows || []) {
    const id = normalizeString(row?.client_profile_id);
    if (!id) continue;
    if (!byProfile.has(id)) byProfile.set(id, []);
    byProfile.get(id).push(row);
  }
  return byProfile;
}

function isCancelledStatus(statusValue) {
  const status = String(statusValue || '').trim().toLowerCase();
  return status.startsWith('cancelled');
}

function templateRangeContainsDate(template, dateString) {
  const validFrom = normalizeString(template?.valid_from) || '0001-01-01';
  const validUntil = normalizeString(template?.valid_until) || '9999-12-31';
  return validFrom <= dateString && dateString <= validUntil;
}

function buildInstanceInterval(instanceRow) {
  // Someone who cancelled is free at that time, as in create_lesson_with_participants.
  const present = (instanceRow.participants || []).filter((row) => ['scheduled', 'attended'].includes(row.participant_status));
  const start = new Date(instanceRow.datetime_start);
  const durationMinutes = Number(instanceRow.duration_minutes || 0);
  const end = new Date(start.getTime() + durationMinutes * 60000);

  return {
    id: instanceRow.id,
    template_id: instanceRow.template_id || null,
    instructor_employee_id: instanceRow.instructor_employee_id || null,
    service_id: instanceRow.service_id || null,
    status: instanceRow.status || null,
    startMs: start.getTime(),
    endMs: end.getTime(),
    studentIds: present.map((row) => row.student_id).filter(Boolean),
    participantCount: present.length,
  };
}

function candidateInterval(candidate) {
  const start = new Date(candidate.datetime_start);
  const end = new Date(start.getTime() + Number(candidate.duration_minutes) * 60000);

  return {
    id: null,
    template_id: candidate.template_id,
    instructor_employee_id: candidate.instructor_employee_id,
    service_id: candidate.service_id,
    status: 'scheduled',
    startMs: start.getTime(),
    endMs: end.getTime(),
    studentIds: candidate.template_participants.map((participant) => participant.student_id),
    participantCount: candidate.template_participants.length,
  };
}

function resolveOverrideMap(overridesRows) {
  const map = new Map();
  for (const row of overridesRows || []) {
    if (!row?.template_id || !row?.target_date) continue;
    map.set(`${row.template_id}|${row.target_date}`, row);
  }
  return map;
}

function parseBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

function generateRunId() {
  if (crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `run-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function buildStudentName(profile) {
  if (!profile || typeof profile !== 'object') {
    return '';
  }
  return [profile.first_name, profile.middle_name, profile.last_name].filter(Boolean).join(' ').trim();
}

function buildServiceName(service) {
  return normalizeString(service?.name) || normalizeString(service?.service_name) || '';
}

function normalizeRetryItems(value) {
  if (!Array.isArray(value)) {
    return { items: [], valid: value == null };
  }

  const seen = new Set();
  const items = [];

  for (const entry of value) {
    const templateId = normalizeString(entry?.template_id || entry?.templateId);
    const targetDate = normalizeString(entry?.target_date || entry?.targetDate);
    if (!templateId || !targetDate || !isRecordDateKey(targetDate)) {
      return { items: [], valid: false };
    }

    const key = `${templateId}|${targetDate}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push({ template_id: templateId, target_date: targetDate });
  }

  return { items, valid: true };
}

function buildRetryLookup(items) {
  const map = new Map();
  for (const item of items || []) {
    if (!item?.template_id || !item?.target_date) continue;
    if (!map.has(item.template_id)) {
      map.set(item.template_id, new Set());
    }
    map.get(item.template_id).add(item.target_date);
  }
  return map;
}

function buildRetryItem(templateId, targetDate) {
  return {
    template_id: templateId || null,
    target_date: targetDate || null,
  };
}

function buildRepairTargets(entry) {
  const targets = [];
  const studentId = normalizeString(entry?.student_id);
  const templateId = normalizeString(entry?.template_id);

  if (studentId) {
    targets.push({
      type: 'student_profile',
      label: 'student_profile',
      student_id: studentId,
      path: `/students/${studentId}/overview`,
    });
  }

  if (templateId) {
    targets.push({
      type: 'template_edit',
      label: 'template_edit',
      template_id: templateId,
      path: `/calendar/templates?edit_template_id=${templateId}`,
    });
  }

  return targets;
}

function buildIssueMessage(entry) {
  const directMessage = normalizeString(entry?.message);
  if (directMessage) {
    return directMessage;
  }

  if (Array.isArray(entry?.issues) && entry.issues.length > 0) {
    const issueMessages = entry.issues
      .map((issue) => normalizeString(issue?.message) || normalizeString(issue?.type))
      .filter(Boolean);
    if (issueMessages.length > 0) {
      return issueMessages.join(' | ');
    }
  }

  return normalizeString(entry?.type) || 'generation_issue';
}

function buildActionableIssues({ conflicts, applied }) {
  const conflictIssues = Array.isArray(conflicts)
    ? conflicts.map((entry) => ({
      source: 'preview_conflict',
      issue_type: normalizeString(entry?.type) || normalizeString(entry?.issues?.[0]?.type) || 'generation_conflict',
      issue_types: Array.isArray(entry?.issues)
        ? entry.issues.map((issue) => normalizeString(issue?.type)).filter(Boolean)
        : [],
      message: buildIssueMessage(entry),
      template_id: normalizeString(entry?.template_id) || null,
      student_id: normalizeString(entry?.student_id) || null,
      student_name: normalizeString(entry?.student_name) || '',
      client_profile_id: normalizeString(entry?.client_profile_id) || null,
      service_name: normalizeString(entry?.service_name) || '',
      datetime_start: normalizeString(entry?.datetime_start) || null,
      target_date: normalizeString(entry?.target_date) || null,
      time_of_day: normalizeString(entry?.time_of_day) || extractTimePart(entry?.datetime_start) || null,
      retry_item: entry?.retry_item?.template_id && entry?.retry_item?.target_date
        ? {
          template_id: entry.retry_item.template_id,
          target_date: entry.retry_item.target_date,
        }
        : null,
      repair_targets: Array.isArray(entry?.repair_targets) && entry.repair_targets.length > 0
        ? entry.repair_targets
        : buildRepairTargets(entry),
    }))
    : [];

  const applyIssues = Array.isArray(applied?.errors)
    ? applied.errors.map((entry) => ({
      source: 'apply_error',
      issue_type: normalizeString(entry?.type) || 'apply_error',
      issue_types: [normalizeString(entry?.type) || 'apply_error'],
      message: buildIssueMessage(entry),
      template_id: normalizeString(entry?.template_id) || null,
      student_id: normalizeString(entry?.student_id) || null,
      student_name: normalizeString(entry?.student_name) || '',
      client_profile_id: normalizeString(entry?.client_profile_id) || null,
      service_name: normalizeString(entry?.service_name) || '',
      datetime_start: normalizeString(entry?.datetime_start) || null,
      target_date: normalizeString(entry?.target_date) || null,
      time_of_day: normalizeString(entry?.time_of_day) || extractTimePart(entry?.datetime_start) || null,
      retry_item: entry?.retry_item?.template_id && entry?.retry_item?.target_date
        ? {
          template_id: entry.retry_item.template_id,
          target_date: entry.retry_item.target_date,
        }
        : null,
      repair_targets: buildRepairTargets(entry),
    }))
    : [];

  // HMO warnings (source: 'hmo_warning') are intentionally excluded from actionable_issues.
  // They are informational — the lesson slot was already added to proposals before the HMO
  // coverage check runs, so no lesson creation was blocked.  They are surfaced via the
  // dedicated `warnings` array and the hmo_coverage_warnings summary counter.

  return [...conflictIssues, ...applyIssues];
}

/**
 * Why a lesson is not created though its template is right: the instructor was disabled, or
 * is away the whole day. The same rules as scheduling by hand (api/calendar). Null when it can be.
 */
function describeUnavailable({ instructor, onLeave }) {
  const name = [instructor?.first_name, instructor?.last_name].filter(Boolean).join(' ') || 'מדריך/ה';
  if (instructor?.is_active === false) {
    return { type: 'instructor_inactive', message: `כרטיס העובד/ת של ${name} מושבת, ולכן השיעור לא נוצר. אפשר לבחור מדריך/ה אחר/ת בשיעור הקבוע.` };
  }
  if (onLeave) {
    return { type: 'instructor_on_leave', message: `ל${name} רשומה היעדרות ביום הזה, ולכן השיעור לא נוצר. אפשר לקבוע אותו ביומן עם מדריך/ה אחר/ת.` };
  }
  return null;
}

function collectCandidateConflicts(candidate, candidateIntervalValue, intervals, maxStudents) {
  const found = [];

  for (const interval of intervals) {
    if (isCancelledStatus(interval.status)) {
      continue;
    }

    if (!overlaps(candidateIntervalValue.startMs, candidateIntervalValue.endMs, interval.startMs, interval.endMs)) {
      continue;
    }

    if (interval.instructor_employee_id === candidate.instructor_employee_id) {
      found.push({
        type: 'instructor_overlap',
        instance_id: interval.id,
        message: 'המדריך כבר משובץ בשיעור אחר בזמן זה.',
      });
    }

    // Check all template participants — any student already booked is a conflict.
    const participantIds = Array.isArray(candidate.template_participants)
      ? candidate.template_participants.map((p) => p.student_id).filter(Boolean)
      : (candidate.student_id ? [candidate.student_id] : []);
    for (const sid of participantIds) {
      if (interval.studentIds.includes(sid)) {
        found.push({
          type: 'student_overlap',
          instance_id: interval.id,
          student_id: sid,
          message: 'התלמיד כבר משובץ בשיעור אחר בזמן זה.',
        });
      }
    }
  }

  if (Number.isFinite(maxStudents) && maxStudents > 0) {
    const overlappingCount = intervals
      .filter((interval) => {
        if (isCancelledStatus(interval.status)) return false;
        if (interval.instructor_employee_id !== candidate.instructor_employee_id) return false;
        if (interval.service_id !== candidate.service_id) return false;
        return overlaps(candidateIntervalValue.startMs, candidateIntervalValue.endMs, interval.startMs, interval.endMs);
      })
      .reduce((sum, interval) => sum + Number(interval.participantCount || 0), 0);

    if (overlappingCount + 1 > maxStudents) {
      found.push({
        type: 'capacity_exceeded',
        message: `הקיבולת חורגת מהמקסימום לשירות זה (${overlappingCount + 1}/${maxStudents}).`,
        current_count: overlappingCount + 1,
        max_capacity: maxStudents,
      });
    }
  }

  return found;
}

function buildDiffResponse({
  generationRunId,
  startDate,
  endDate,
  requestMode,
  templatesConsidered,
  candidateSlots,
  proposals,
  plannedBreaks,
  conflicts,
  warnings,
  skippedExisting,
  skippedOverrides,
  skippedInactiveStudents = [],
  stoppedServices = new Map(),
  applied,
}) {
  const actionableIssues = buildActionableIssues({ conflicts, applied });
  return {
    generation_run_id: generationRunId,
    start_date: startDate,
    end_date: endDate,
    request_mode: requestMode || 'full_range',
    dry_run: !applied,
    summary: {
      templates_considered: templatesConsidered,
      candidate_slots: candidateSlots,
      to_insert_instances: proposals.length,
      to_insert_breaks: plannedBreaks.length,
      skipped_existing: skippedExisting.length,
      skipped_overrides: skippedOverrides.length,
      skipped_inactive_students: skippedInactiveStudents.length,
      conflicts: conflicts.length,
      hmo_coverage_warnings: Array.isArray(warnings) ? warnings.length : 0,
      applied_instances: applied ? applied.createdInstances.length : 0,
      applied_participants: applied ? applied.createdParticipants.length : 0,
      applied_breaks: applied ? applied.createdBreaks : 0,
      apply_errors: applied ? applied.errors.length : 0,
    },
    to_insert_instances: proposals,
    conflicts,
    warnings: warnings || [],
    warnings_notice: null,
    skipped_existing: skippedExisting,
    skipped_overrides: skippedOverrides,
    skipped_inactive_students: skippedInactiveStudents,
    // The disabled services whose weekly lessons were left out, and how many weekly lessons each has.
    stopped_services: Array.from(stoppedServices, ([id, { name, templateIds }]) => ({ service_id: id, service_name: name, templates: templateIds.size })),
    applied: applied || null,
    actionable_issues: actionableIssues,
    retryable_failures: applied
      ? applied.errors
        .filter((entry) => entry?.retry_item?.template_id && entry?.retry_item?.target_date)
        .map((entry) => ({
          type: entry.type,
          message: entry.message,
          template_id: entry.template_id || null,
          student_id: entry.student_id || null,
          student_name: entry.student_name || '',
          client_profile_id: entry.client_profile_id || null,
          service_name: entry.service_name || '',
          datetime_start: entry.datetime_start || null,
          target_date: entry.target_date || null,
          time_of_day: entry.time_of_day || null,
          retry_item: entry.retry_item,
          repair_targets: buildRepairTargets(entry),
        }))
      : [],
  };
}

/** One lesson as create_generated_lessons takes it. */
function buildLessonPayload(proposal, generationRunId) {
  return {
    template_id: proposal.template_id,
    template_updated_at: proposal.template_updated_at,
    occurrence_date: proposal.target_date,
    datetime_start: proposal.datetime_start,
    duration_minutes: proposal.duration_minutes,
    instructor_employee_id: proposal.instructor_employee_id,
    service_id: proposal.service_id,
    override_id: proposal.override_id,
    metadata: {
      generation_run_id: generationRunId,
      generation_mode: 'manual',
      generated_from_template: true,
      ...(proposal.override_id ? { applied_override_id: proposal.override_id } : {}),
    },
    participants: proposal.template_participants.map(({ student_id, client_profile_id }) => ({ student_id, client_profile_id })),
  };
}

/** The breaks the break templates still need: one a week each, and none at a time the instructor has one. */
function planBreaks({ templates, existing, dates }) {
  const takenWeeks = new Set(existing.map((row) => templateWeekKey(row.break_template_id, row)).filter(Boolean));
  const takenTimes = new Set(existing.map((row) => `${row.instructor_employee_id}|${new Date(row.datetime_start).getTime()}`));
  const planned = [];
  for (const template of templates) {
    for (const date of dates) {
      if (!breakTemplateMatchesDate(template, date)) continue;
      const start = localDateTimeToUtc(date, normalizeBreakTemplateTime(template.time_of_day));
      if (!start) continue;
      const time = `${template.instructor_employee_id}|${new Date(start).getTime()}`;
      if (takenWeeks.has(`${template.id}|${weekStartOf(date)}`) || takenTimes.has(time)) continue;
      takenTimes.add(time);
      planned.push({
        instructor_employee_id: template.instructor_employee_id,
        datetime_start: start,
        duration_minutes: template.duration_minutes,
        break_type: template.break_type || 'break',
        note: template.note || null,
        break_template_id: template.id,
        template_occurrence_date: date,
      });
    }
  }
  return planned;
}

export default async function calendarGenerate(context, req) {
  const method = String(req.method || 'POST').toUpperCase();
  if (method !== 'POST') {
    return respond(context, 405, { message: 'method_not_allowed' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('calendar/generate missing Supabase admin credentials');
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
    context.log?.error?.('calendar/generate failed to validate token', { message: error?.message });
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
  const userEmail = normalizeString(authResult.data.user.email) || `missing-email-${userId}`;

  const body = parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'calendar/generate' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }
  attachErrorTracking(context, req, supabase, { orgId, userId, metadata: { endpoint: 'calendar-generate' } });

  const { items: retryItems, valid: retryItemsValid } = normalizeRetryItems(body?.retry_items || body?.retryItems);
  if (!retryItemsValid) {
    return respond(context, 400, { message: 'invalid_retry_items' });
  }

  let startDate = normalizeString(body?.start_date || body?.startDate);
  let endDate = normalizeString(body?.end_date || body?.endDate);
  const dryRun = parseBoolean(body?.dry_run ?? body?.dryRun, true);
  const requestMode = retryItems.length > 0 ? 'retry_failed' : 'full_range';

  if ((!isRecordDateKey(startDate) || !isRecordDateKey(endDate)) && retryItems.length > 0) {
    const sortedRetryDates = retryItems.map((item) => item.target_date).sort();
    startDate = sortedRetryDates[0] || '';
    endDate = sortedRetryDates[sortedRetryDates.length - 1] || '';
  }

  if (!isRecordDateKey(startDate) || !isRecordDateKey(endDate)) {
    return respond(context, 400, { message: 'invalid_date_range' });
  }

  if (endDate < startDate) {
    return respond(context, 400, { message: 'invalid_date_range' });
  }

  const rangeDays = enumerateDates(startDate, endDate).length;
  if (rangeDays > MAX_GENERATION_DAYS) {
    return respond(context, 400, withUserMessage({ message: `אפשר ליצור שיעורים לטווח של עד ${MAX_GENERATION_DAYS} ימים בכל פעם.`, code: 'date_range_too_large' }));
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('calendar/generate failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, { error: membershipError });
  }

  if (!role || !isAdminOrOffice(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const generationRunId = generateRunId();
  const retryLookup = buildRetryLookup(retryItems);

  const { data: templates, error: templatesError } = await readAllPages(() => withOrgScope(supabase, 'lesson_templates', orgId)
    .select('id, student_id, instructor_employee_id, service_id, day_of_week, time_of_day, duration_minutes, valid_from, valid_until, is_active, updated_at')
    .eq('is_active', true)
    .lte('valid_from', endDate)
    .or(`valid_until.is.null,valid_until.gte.${startDate}`)
    .order('day_of_week', { ascending: true })
    .order('time_of_day', { ascending: true })
    .order('id', { ascending: true }));

  if (templatesError) {
    context.log?.error?.('calendar/generate failed to load templates', { message: templatesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_templates' }, undefined, { error: templatesError });
  }

  const templateRows = retryItems.length > 0 ? templates.filter((row) => retryLookup.has(row.id)) : templates;

  // Load lesson_template_participants for all templates (new SSOT for multi-student).
  // Fall back to template.student_id for old records not yet migrated.
  const { data: templateParticipantRows, error: templateParticipantsError } = await selectInChunks(
    () => withOrgScope(supabase, 'lesson_template_participants', orgId)
      .select('template_id, student_id, valid_until')
      .order('id', { ascending: true }),
    'template_id',
    templateRows.map((r) => r.id),
    { pageSize: PAGE_SIZE },
  );

  if (templateParticipantsError) {
    context.log?.error?.('calendar/generate failed to load template participants', { message: templateParticipantsError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_students' }, undefined, { error: templateParticipantsError });
  }

  // Build templateId -> [student_id, ...] map.
  // If a template has no rows in lesson_template_participants, fall back to student_id column.
  const participantsByTemplateId = new Map();
  // The last day of a place, for a student who leaves the farm from a date.
  const placeEnds = new Map();
  for (const row of templateParticipantRows || []) {
    if (!row?.template_id || !row?.student_id) continue;
    const existing = participantsByTemplateId.get(row.template_id) || [];
    existing.push(row.student_id);
    if (row.valid_until) placeEnds.set(`${row.template_id}|${row.student_id}`, row.valid_until);
    participantsByTemplateId.set(row.template_id, existing);
  }
  // Apply fallback for templates with no participant rows (pre-migration)
  for (const template of templateRows) {
    if (!participantsByTemplateId.has(template.id) && template.student_id) {
      participantsByTemplateId.set(template.id, [template.student_id]);
    }
  }

  const templateStudentIds = Array.from(new Set(
    [...participantsByTemplateId.values()].flat().filter(Boolean),
  ));
  const { data: templateStudentRows, error: templateStudentsError } = await selectInChunks(
    () => withOrgScope(supabase, 'students', orgId).select('id, client_profile_id'),
    'id',
    templateStudentIds,
  );

  if (templateStudentsError) {
    context.log?.error?.('calendar/generate failed to load template students', { message: templateStudentsError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_students' }, undefined, { error: templateStudentsError });
  }

  const templateClientProfileIds = Array.from(new Set((templateStudentRows || []).map((row) => normalizeString(row?.client_profile_id)).filter(Boolean)));
  const { data: templateClientProfiles, error: templateClientProfilesError } = await selectInChunks(
    () => withOrgScope(supabase, 'client_profiles', orgId).select('id, first_name, middle_name, last_name'),
    'id',
    templateClientProfileIds,
  );

  if (templateClientProfilesError) {
    context.log?.error?.('calendar/generate failed to load template client profiles', { message: templateClientProfilesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_students' }, undefined, { error: templateClientProfilesError });
  }

  const clientProfileIdByStudentId = new Map(
    (templateStudentRows || []).map((row) => [row.id, row.client_profile_id || null]),
  );
  const clientProfileById = new Map(
    (templateClientProfiles || []).map((row) => [row.id, row]),
  );

  // The dated client status (client_settings_history): a lesson is generated only for students
  // whose client is active on that date. All status rows of the org, paged (no id list).
  let statusRowsByProfileId;
  try {
    statusRowsByProfileId = groupStatusRowsByProfile(await loadClientStatusRows(supabase, orgId));
  } catch (statusError) {
    context.log?.error?.('calendar/generate failed to load client status', { message: statusError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_students' }, undefined, { error: statusError });
  }
  const studentNameByStudentId = new Map(
    (templateStudentRows || []).map((row) => [
      row.id,
      buildStudentName(clientProfileById.get(row.client_profile_id || '')) || '',
    ]),
  );
  const serviceIds = Array.from(new Set(templateRows.map((row) => normalizeString(row?.service_id)).filter(Boolean)));
  const { data: serviceRows, error: servicesError } = await selectInChunks(
    () => withOrgScope(supabase, 'Services', orgId).select('id, name, is_active'),
    'id',
    serviceIds,
  );

  if (servicesError) {
    context.log?.error?.('calendar/generate failed to load services', { message: servicesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_services' }, undefined, { error: servicesError });
  }

  const serviceNameById = new Map(
    (serviceRows || []).map((row) => [row.id, buildServiceName(row)]),
  );

  const serviceById = new Map((serviceRows || []).map((row) => [row.id, row]));

  const templateIds = templateRows.map((row) => row.id);
  // Whole weeks: a lesson that moved to another day of its week is still the template's lesson.
  const firstWeekDay = weekStartOf(startDate);
  const lastWeekDay = addDays(weekStartOf(endDate), 6);
  const instanceRangeBounds = localDateRangeUtc(firstWeekDay, lastWeekDay);
  if (!instanceRangeBounds?.startIso || !instanceRangeBounds?.endExclusiveIso) {
    return respond(context, 400, { message: 'invalid_generation_date_range' });
  }

  // By the lesson's own time, or by the date its template put it on (it may have moved out of the range).
  const inWeeks = `and(datetime_start.gte.${instanceRangeBounds.startIso},datetime_start.lt.${instanceRangeBounds.endExclusiveIso}),`
    + `and(template_occurrence_date.gte.${firstWeekDay},template_occurrence_date.lte.${lastWeekDay})`;
  const [
    { data: overridesRows, error: overridesError },
    { data: existingRows, error: existingError },
    { data: capabilitiesRows, error: capabilitiesError },
    { data: breakTemplateRows, error: breakTemplatesError },
    { data: existingBreakRows, error: existingBreaksError },
    { data: employeeRows, error: employeesError },
  ] = await Promise.all([
    selectInChunks(
      () => withOrgScope(supabase, 'lesson_template_overrides', orgId)
        .select('id, template_id, target_date, override_type, new_instructor_employee_id, new_service_id, new_time_of_day, new_duration_minutes, note')
        .gte('target_date', startDate)
        .lte('target_date', endDate)
        .order('id', { ascending: true }),
      'template_id',
      templateIds,
      { pageSize: PAGE_SIZE },
    ),
    readAllPages(() => withOrgScope(supabase, 'lesson_instances', orgId)
      .select('id, template_id, template_occurrence_date, datetime_start, duration_minutes, instructor_employee_id, service_id, status, participants:lesson_participants(student_id, participant_status)')
      .or(inWeeks)
      .order('id', { ascending: true })),
    readAllPages(() => withOrgScope(supabase, 'instructor_service_capabilities', orgId)
      .select('employee_id, service_id, max_students')
      .order('id', { ascending: true })),
    readAllPages(() => withOrgScope(supabase, 'instructor_break_templates', orgId)
      .select('id, instructor_employee_id, day_of_week, time_of_day, duration_minutes, break_type, note, valid_from, valid_until')
      .eq('is_active', true)
      .order('id', { ascending: true })),
    readAllPages(() => withOrgScope(supabase, 'instructor_breaks', orgId)
      .select('id, instructor_employee_id, datetime_start, break_template_id, template_occurrence_date')
      .or(inWeeks)
      .order('id', { ascending: true })),
    readAllPages(() => withOrgScope(supabase, 'Employees', orgId)
      .select('id, first_name, last_name, is_active')
      .order('id', { ascending: true })),
  ]);

  if (overridesError) {
    context.log?.error?.('calendar/generate failed to load overrides', { message: overridesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_template_overrides' }, undefined, { error: overridesError });
  }

  if (existingError) {
    context.log?.error?.('calendar/generate failed to load existing instances', { message: existingError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_instances' }, undefined, { error: existingError });
  }

  if (capabilitiesError) {
    context.log?.error?.('calendar/generate failed to load instructor capabilities', { message: capabilitiesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_capabilities' }, undefined, { error: capabilitiesError });
  }

  if (breakTemplatesError || existingBreaksError) {
    const breaksError = breakTemplatesError || existingBreaksError;
    context.log?.error?.('calendar/generate failed to load breaks', { message: breaksError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_breaks' }, undefined, { error: breaksError });
  }

  if (employeesError) {
    context.log?.error?.('calendar/generate failed to load employees', { message: employeesError.message });
    return respondTracked(context, 500, { message: 'failed_to_load_employees' }, undefined, { error: employeesError });
  }
  const employeeById = new Map(employeeRows.map((row) => [row.id, row]));

  // Full leave days as `employee|date`; on a half day there are lessons.
  let leaveDays;
  try {
    const rows = await fetchApprovedLeaveDaysOf(supabase, orgId, {
      employeeIds: [
        ...templateRows.map((row) => row.instructor_employee_id),
        ...overridesRows.map((row) => row.new_instructor_employee_id),
      ].filter(Boolean),
      startDate,
      endDate,
    });
    leaveDays = new Set(rows.filter((row) => !isHalfDayLeaveRow(row)).map((row) => `${row.employee_id}|${row.leave_date}`));
  } catch (leaveError) {
    context.log?.error?.('calendar/generate failed to load leave days', { message: leaveError?.message });
    return respondTracked(context, 500, { message: 'failed_to_load_leave_days' }, undefined, { error: leaveError });
  }

  const overrideServiceIds = Array.from(new Set(
    (overridesRows || [])
      .map((row) => normalizeString(row?.new_service_id))
      .filter((serviceId) => serviceId && !serviceNameById.has(serviceId)),
  ));
  if (overrideServiceIds.length > 0) {
    const { data: overrideServiceRows, error: overrideServicesError } = await selectInChunks(
      () => withOrgScope(supabase, 'Services', orgId).select('id, name, is_active'),
      'id',
      overrideServiceIds,
    );
    if (overrideServicesError) {
      context.log?.error?.('calendar/generate failed to load override services', { message: overrideServicesError.message });
      return respondTracked(context, 500, { message: 'failed_to_load_services' }, undefined, { error: overrideServicesError });
    }
    for (const row of overrideServiceRows || []) {
      serviceById.set(row.id, row);
      serviceNameById.set(row.id, buildServiceName(row));
    }
  }

  const overrideMap = resolveOverrideMap(overridesRows);

  const existingIntervals = (Array.isArray(existingRows) ? existingRows : [])
    .map((row) => buildInstanceInterval(row))
    .filter((interval) => Number.isFinite(interval.startMs) && Number.isFinite(interval.endMs));

  const planningIntervals = [...existingIntervals];

  const existingTemplateWeeks = new Set(existingRows.map((row) => templateWeekKey(row.template_id, row)).filter(Boolean));

  const capabilityMap = new Map();
  for (const row of capabilitiesRows || []) {
    if (!row?.employee_id || !row?.service_id) continue;
    capabilityMap.set(`${row.employee_id}|${row.service_id}`, Number(row.max_students || 0));
  }

  const dates = enumerateDates(startDate, endDate);
  const proposals = [];
  const conflicts = [];
  const warnings = [];
  // The HMO warnings start from the live engine: each authorization's consumed and reserved
  // lessons; every lesson this run proposes inside it is added as it is planned.
  let hmoAuthorizations = [];
  let hmoCommittedLessons = new Map();
  try {
    // With no ids it would read the whole org.
    hmoAuthorizations = templateStudentIds.length > 0
      ? await loadHmoAuthorizations(supabase, { orgId, studentIds: templateStudentIds })
      : [];
    hmoCommittedLessons = await loadAuthorizationCommittedLessons(
      supabase,
      orgId,
      hmoAuthorizations.filter((row) => row.valid_from <= endDate && (!row.expires_at || row.expires_at >= startDate)),
    );
  } catch (hmoError) {
    context.log?.error?.('calendar/generate failed to load HMO usage', { message: hmoError?.message });
    return respondTracked(context, 500, { message: 'failed_to_load_hmo_coverage' }, undefined, { error: hmoError });
  }
  const skippedExisting = [];
  const skippedOverrides = [];
  const skippedInactiveStudents = [];
  const stoppedServices = new Map();
  let candidateSlots = 0;

  for (const template of templateRows) {
    const templateTime = normalizeTimeHms(template.time_of_day);
    if (!templateTime) {
      continue;
    }

    for (const date of dates) {
      if (retryItems.length > 0) {
        const allowedDates = retryLookup.get(template.id);
        if (!allowedDates || !allowedDates.has(date)) {
          continue;
        }
      }

      if (dayTokenForDate(date) !== normalizeDayToken(template.day_of_week)) {
        continue;
      }

      if (!templateRangeContainsDate(template, date)) {
        continue;
      }

      candidateSlots += 1;
      const override = overrideMap.get(`${template.id}|${date}`) || null;

      if (override?.override_type === 'cancel') {
        skippedOverrides.push({
          template_id: template.id,
          student_id: template.student_id,
          target_date: date,
          reason: 'override_cancel',
          override_id: override.id,
        });
        continue;
      }

      const finalInstructorId = override?.new_instructor_employee_id || template.instructor_employee_id;
      const finalServiceId = override?.new_service_id || template.service_id;
      const finalServiceName = serviceNameById.get(finalServiceId) || '';
      const finalTime = normalizeTimeHms(override?.new_time_of_day || template.time_of_day);
      const finalDuration = Number(override?.new_duration_minutes || template.duration_minutes);

      // Resolve all participants for this template.
      const templateStudentList = participantsByTemplateId.get(template.id) || [];
      const templateParticipants = templateStudentList.map((sid) => ({
        student_id: sid,
        client_profile_id: clientProfileIdByStudentId.get(sid) || null,
        student_name: studentNameByStudentId.get(sid) || '',
      }));
      // A student suspended or inactive on this date stays in the template but gets no lesson.
      const resolvedParticipants = [];
      for (const participant of templateParticipants) {
        if (date > (placeEnds.get(`${template.id}|${participant.student_id}`) || date)) continue;
        const statusRows = statusRowsByProfileId.get(participant.client_profile_id) || [];
        if (participant.client_profile_id && clientStatusOnDate(statusRows, date) === 'inactive') {
          skippedInactiveStudents.push({
            template_id: template.id,
            student_id: participant.student_id,
            student_name: participant.student_name,
            client_profile_id: participant.client_profile_id,
            target_date: date,
            reason: 'client_inactive_on_date',
          });
          continue;
        }
        resolvedParticipants.push(participant);
      }
      if (templateParticipants.length > 0 && resolvedParticipants.length === 0) {
        continue;
      }

      // For backward-compat display fields on errors, use the first participant.
      const primaryStudentId = resolvedParticipants[0]?.student_id || template.student_id || null;
      const primaryClientProfileId = resolvedParticipants[0]?.client_profile_id || null;
      const primaryStudentName = resolvedParticipants[0]?.student_name || '';

      if (!finalInstructorId || !finalServiceId || !finalTime || !Number.isFinite(finalDuration) || finalDuration <= 0) {
        conflicts.push({
          type: 'invalid_template_data',
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          message: 'פרטי השיעור הקבוע או החריגה אינם תקינים, ולכן השיעור לא נוצר.',
          retry_item: buildRetryItem(template.id, date),
        });
        continue;
      }

      // Every participant must have a client_profile_id to be inserted as a lesson_participant.
      const participantsMissingProfile = resolvedParticipants.filter((p) => !p.client_profile_id);
      if (participantsMissingProfile.length > 0) {
        for (const missing of participantsMissingProfile) {
          conflicts.push({
            type: 'missing_client_profile_link',
            template_id: template.id,
            student_id: missing.student_id,
            student_name: missing.student_name,
            client_profile_id: null,
            service_name: finalServiceName,
            target_date: date,
            message: 'לתלמיד/ה בשיעור הקבוע אין כרטיס לקוח, ולכן השיעור לא נוצר.',
            retry_item: buildRetryItem(template.id, date),
          });
        }
        continue;
      }

      if (existingTemplateWeeks.has(`${template.id}|${weekStartOf(date)}`)) {
        skippedExisting.push({
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          time_of_day: finalTime,
          reason: 'matching_template_instance_exists',
          retry_item: buildRetryItem(template.id, date),
        });
        continue;
      }

      // A disabled service is a decision, not a problem to repair: one line per service, no issues.
      if (serviceById.get(finalServiceId)?.is_active === false) {
        const stopped = stoppedServices.get(finalServiceId) || { name: finalServiceName, templateIds: new Set() };
        stopped.templateIds.add(template.id);
        stoppedServices.set(finalServiceId, stopped);
        continue;
      }

      const unavailable = describeUnavailable({
        instructor: employeeById.get(finalInstructorId),
        onLeave: leaveDays.has(`${finalInstructorId}|${date}`),
      });
      if (unavailable) {
        conflicts.push({
          ...unavailable,
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          time_of_day: finalTime,
          retry_item: buildRetryItem(template.id, date),
        });
        continue;
      }

      // A template keeps its weekday and time; only the one occurrence whose start falls in the
      // hour the clock skips (spring forward) is not created, and the office is told.
      const clockChange = describeLessonStartClockChange(date, finalTime);
      if (clockChange?.blocking) {
        conflicts.push({
          type: GENERATION_SKIPPED_BY_CLOCK_CHANGE_TYPE,
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          time_of_day: finalTime,
          message: `${clockChange.message} המפגש הזה לא נוצר; אפשר לקבוע אותו ידנית בשעה אחרת.`,
        });
        continue;
      }

      const datetimeStartIso = localDateTimeToUtc(date, finalTime);
      if (!datetimeStartIso) {
        conflicts.push({
          type: 'invalid_datetime',
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          time_of_day: finalTime,
          message: 'תאריך/שעה לא תקינים עבור יצירת מופע.',
          retry_item: buildRetryItem(template.id, date),
        });
        continue;
      }

      const candidate = {
        template_id: template.id,
        template_updated_at: template.updated_at,
        // Legacy single-student display fields (first participant)
        student_id: primaryStudentId,
        student_name: primaryStudentName,
        client_profile_id: primaryClientProfileId,
        // All participants for this template slot
        template_participants: resolvedParticipants,
        service_name: finalServiceName,
        instructor_employee_id: finalInstructorId,
        service_id: finalServiceId,
        datetime_start: datetimeStartIso,
        duration_minutes: finalDuration,
        target_date: date,
        time_of_day: finalTime,
        override_id: override?.id || null,
        override_type: override?.override_type || null,
        retry_item: buildRetryItem(template.id, date),
      };

      const interval = candidateInterval(candidate);
      if (!Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs)) {
        conflicts.push({
          type: 'invalid_datetime',
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          target_date: date,
          message: 'תאריך/שעה לא תקינים עבור יצירת מופע.',
          retry_item: buildRetryItem(template.id, date),
        });
        continue;
      }

      const maxStudents = capabilityMap.get(`${candidate.instructor_employee_id}|${candidate.service_id}`) || null;
      const candidateConflicts = collectCandidateConflicts(candidate, interval, planningIntervals, maxStudents);

      if (candidateConflicts.length > 0) {
        conflicts.push({
          template_id: template.id,
          student_id: primaryStudentId,
          student_name: primaryStudentName,
          client_profile_id: primaryClientProfileId,
          service_name: finalServiceName,
          datetime_start: candidate.datetime_start,
          target_date: candidate.target_date,
          time_of_day: candidate.time_of_day,
          duration_minutes: candidate.duration_minutes,
          issues: candidateConflicts,
          retry_item: candidate.retry_item,
        });
        continue;
      }

      proposals.push(candidate);
      // Check HMO coverage for every participant.
      const participantsForCoverage = Array.isArray(candidate.template_participants) && candidate.template_participants.length > 0
        ? candidate.template_participants
        : (candidate.student_id ? [{ student_id: candidate.student_id }] : []);
      for (const participant of participantsForCoverage) {
        if (!participant.student_id) continue;
        const coverageDecision = decideAuthorizationCoverage({
          authorizations: hmoAuthorizations,
          usedById: hmoCommittedLessons,
          studentId: participant.student_id,
          serviceId: candidate.service_id,
          lessonDate: candidate.datetime_start,
        });
        const hmoWarning = buildCoverageWarningFromDecision(
          { ...candidate, student_id: participant.student_id },
          coverageDecision,
        );
        if (hmoWarning) {
          warnings.push(hmoWarning);
        }
        if (coverageDecision?.status === 'covered' && coverageDecision.authorization_id) {
          hmoCommittedLessons.set(
            coverageDecision.authorization_id,
            Number(hmoCommittedLessons.get(coverageDecision.authorization_id) || 0) + 1,
          );
        }
      }
      planningIntervals.push(interval);
    }
  }

  const plannedBreaks = planBreaks({
    // A disabled employee has no working day to break. A run of chosen lessons creates only them.
    templates: retryItems.length > 0 ? [] : breakTemplateRows.filter((row) => employeeById.get(row.instructor_employee_id)?.is_active !== false),
    existing: existingBreakRows,
    dates,
  });

  const applied = {
    createdInstances: [],
    createdParticipants: [],
    createdBreaks: 0,
    errors: [],
  };

  if (!dryRun) {
    const reportFailure = (type, proposal, participant = proposal) => applied.errors.push({
      type,
      template_id: proposal.template_id,
      student_id: participant.student_id,
      student_name: participant.student_name || '',
      client_profile_id: participant.client_profile_id || null,
      service_name: proposal.service_name || '',
      datetime_start: proposal.datetime_start,
      target_date: proposal.target_date,
      time_of_day: proposal.time_of_day,
      message: APPLY_ERROR_MESSAGES[type],
      retry_item: proposal.retry_item,
    });

    for (const batch of chunkArray(proposals, LESSONS_PER_REQUEST)) {
      const { data: outcomes, error: batchError } = await supabase.rpc('create_generated_lessons', {
        p_org_id: orgId,
        p_lessons: batch.map((proposal) => buildLessonPayload(proposal, generationRunId)),
        p_actor_user_id: userId,
      });
      if (batchError || outcomes?.length !== batch.length) {
        context.log?.error?.('calendar/generate failed to create a batch of lessons', { message: batchError?.message, lessons: batch.length });
        batch.forEach((proposal) => reportFailure('instance_insert_failed', proposal));
        continue;
      }

      batch.forEach((proposal, index) => {
        const outcome = outcomes[index];
        if (outcome.outcome === 'created') {
          const participantByStudentId = new Map(proposal.template_participants.map((entry) => [entry.student_id, entry]));
          for (const created of outcome.participants) {
            const participant = participantByStudentId.get(created.student_id);
            applied.createdParticipants.push({
              id: created.id,
              lesson_instance_id: outcome.lesson_instance_id,
              student_id: created.student_id,
              student_name: participant?.student_name || '',
              client_profile_id: participant?.client_profile_id || null,
            });
          }
          applied.createdInstances.push({
            id: outcome.lesson_instance_id,
            template_id: proposal.template_id,
            student_id: proposal.student_id,
            student_name: proposal.student_name || '',
            datetime_start: proposal.datetime_start,
            target_date: proposal.target_date,
            time_of_day: proposal.time_of_day,
          });
        } else if (outcome.outcome === 'exists') {
          // Another run created it after this one read the calendar.
          skippedExisting.push({
            template_id: proposal.template_id,
            student_id: proposal.student_id,
            student_name: proposal.student_name || '',
            client_profile_id: proposal.client_profile_id,
            service_name: proposal.service_name,
            target_date: proposal.target_date,
            time_of_day: proposal.time_of_day,
            reason: 'matching_template_instance_exists',
            retry_item: proposal.retry_item,
          });
        } else if (outcome.outcome === 'changed') {
          reportFailure('plan_changed', proposal);
        } else {
          context.log?.error?.('calendar/generate failed to create a lesson', {
            message: outcome.error, step: outcome.step, templateId: proposal.template_id, date: proposal.target_date,
          });
          if (outcome.step === 'participants' && proposal.template_participants.length > 0) {
            proposal.template_participants.forEach((participant) => reportFailure('participant_insert_failed', proposal, participant));
          } else {
            reportFailure('instance_insert_failed', proposal);
          }
        }
      });
    }

    for (const batch of chunkArray(plannedBreaks, PAGE_SIZE)) {
      const { data: createdBreaks, error: breaksError } = await withOrgScope(supabase, 'instructor_breaks', orgId)
        .upsert(batch.map((row) => ({ ...row, org_id: orgId, created_by: userId })), {
          onConflict: 'org_id,break_template_id,template_occurrence_date',
          ignoreDuplicates: true,
        })
        .select('id');
      if (breaksError) {
        context.log?.error?.('calendar/generate failed to create breaks', { message: breaksError.message, breaks: batch.length });
        applied.errors.push({ type: 'break_insert_failed', message: APPLY_ERROR_MESSAGES.break_insert_failed });
        continue;
      }
      applied.createdBreaks += createdBreaks.length;
    }
  }

  const responsePayload = buildDiffResponse({
    generationRunId,
    startDate,
    endDate,
    requestMode,
    templatesConsidered: templateRows.length,
    candidateSlots,
    proposals,
    plannedBreaks,
    conflicts,
    warnings,
    skippedExisting,
    skippedOverrides,
    skippedInactiveStudents,
    stoppedServices,
    applied: dryRun ? null : applied,
  });

  try {
    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail,
      userRole: role,
      actionType: dryRun ? AUDIT_ACTIONS.CALENDAR_GENERATION_DRY_RUN : AUDIT_ACTIONS.CALENDAR_GENERATION_APPLIED,
      actionCategory: AUDIT_CATEGORIES.CALENDAR,
      resourceType: 'calendar_generation',
      resourceId: generationRunId,
      details: {
        start_date: startDate,
        end_date: endDate,
        summary: responsePayload.summary,
      },
    });
  } catch (auditError) {
    context.log?.error?.('calendar/generate failed to write audit event', {
      message: auditError?.message,
      generationRunId,
    });
  }

  return respond(context, 200, responsePayload);
}
