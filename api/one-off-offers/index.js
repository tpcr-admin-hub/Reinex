/* eslint-env node */
import { addDays, diffDays, isDateKey, localDateRangeUtc, toInstant } from '../_shared/local-time.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { loadActorNames } from '../_shared/actor-names.js';
import { fetchPrimaryGuardiansByClientProfileIds } from '../_shared/client-profiles.js';
import { clientStatusOnDate, loadClientStatusRows } from '../_shared/client-status.js';
import { fetchApprovedLeaveDaysOf, isHalfDayLeaveRow } from '../_shared/employee-finance.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import { buildOneOffSlots, ONE_OFF_ENTRY_STATUSES } from '../_shared/one-off-matching.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { readAllPages, selectInChunks } from '../_shared/query-chunks.js';
import { formatWaitingListPersonName } from '../_shared/waiting-list-matching.js';

const MAX_DAYS = 14;
const OUTCOMES = new Set(['no_answer', 'not_now', 'accepted']);

function rowsOf({ data, error }) {
  if (error) throw error;
  return data || [];
}

/**
 * The free places of the range that have someone to call, and the people themselves by entry id. With
 * `entryId`, the places of that waiting list entry only.
 */
async function loadOffers(client, orgId, startDate, endDate, entryId = '') {
  const entriesQuery = () => {
    const query = withOrgScope(client, 'waiting_list_entries', orgId)
      .select('id, client_profile_id, desired_service_id, preferred_days, preferred_times, one_off_days, one_off_times, priority_flag, status, notes, created_at, accepts_one_off, seeks_regular_slot, client_profile:client_profiles(first_name, middle_name, last_name, phone, onboarding_status), service:Services(name, duration_minutes, is_active)')
      .eq('accepts_one_off', true)
      .in('status', ONE_OFF_ENTRY_STATUSES);
    return (entryId ? query.eq('id', entryId) : query).order('id', { ascending: true });
  };
  const entries = rowsOf(await readAllPages(entriesQuery))
    .filter((entry) => entry.service?.is_active);
  if (entries.length === 0) return { slots: [], people: {} };

  // A day before the range: a lesson that passes midnight is still in it.
  const { startIso, endExclusiveIso } = localDateRangeUtc(addDays(startDate, -1), endDate);
  const inRange = (table, columns, column) => readAllPages(() => withOrgScope(client, table, orgId)
    .select(columns)
    .gte(column, startIso)
    .lt(column, endExclusiveIso)
    .order('id', { ascending: true }));

  const [instructorResult, capabilityResult, lessonResult, breakResult, contactResult, statusRows] = await Promise.all([
    readAllPages(() => withOrgScope(client, 'Employees', orgId).select('id, first_name, middle_name, last_name, is_active').eq('is_active', true).order('id', { ascending: true })),
    readAllPages(() => withOrgScope(client, 'instructor_service_capabilities', orgId)
      .select('employee_id, service_id, max_students, availability_windows').order('id', { ascending: true })),
    inRange('lesson_instances', 'id, instructor_employee_id, service_id, datetime_start, duration_minutes, status, participants:lesson_participants(client_profile_id, participant_status)', 'datetime_start'),
    inRange('instructor_breaks', 'instructor_employee_id, datetime_start, duration_minutes', 'datetime_start'),
    inRange('one_off_offer_contacts', 'waiting_list_entry_id, instructor_employee_id, offered_start, outcome, created_by, created_at', 'offered_start'),
    loadClientStatusRows(client, orgId),
  ]);
  const instructors = rowsOf(instructorResult);
  const contacts = rowsOf(contactResult);
  const leaveDays = await fetchApprovedLeaveDaysOf(client, orgId, { employeeIds: instructors.map((row) => row.id), startDate, endDate });

  const statusByClient = new Map();
  for (const row of statusRows) {
    if (!statusByClient.has(row.client_profile_id)) statusByClient.set(row.client_profile_id, []);
    statusByClient.get(row.client_profile_id).push(row);
  }

  const slots = buildOneOffSlots({
    startDate,
    endDate,
    entries,
    instructors,
    capabilities: rowsOf(capabilityResult),
    lessons: rowsOf(lessonResult),
    breaks: rowsOf(breakResult),
    fullLeaveDays: leaveDays.filter((row) => !isHalfDayLeaveRow(row)),
    contacts,
    isSuspended: (clientProfileId, dateKey) => clientStatusOnDate(statusByClient.get(clientProfileId) || [], dateKey) === 'inactive',
  });

  const offered = new Set(slots.flatMap((slot) => slot.candidates.map((candidate) => candidate.entry_id)));
  const wanted = entries.filter((entry) => offered.has(entry.id));
  const clientIds = [...new Set(wanted.map((entry) => entry.client_profile_id))];
  const [students, guardians, actors] = await Promise.all([
    selectInChunks(() => withOrgScope(client, 'students', orgId).select('id, client_profile_id'), 'client_profile_id', clientIds).then(rowsOf),
    fetchPrimaryGuardiansByClientProfileIds(client, orgId, clientIds).then(({ data, error }) => {
      if (error) throw error;
      return data;
    }),
    loadActorNames(client, contacts.map((contact) => contact.created_by)).then(({ names, error }) => {
      if (error) throw error;
      return names;
    }),
  ]);
  const studentOf = new Map(students.map((row) => [row.client_profile_id, row.id]));

  const people = Object.fromEntries(wanted.map((entry) => {
    const guardian = guardians.get(entry.client_profile_id);
    return [entry.id, {
      name: formatWaitingListPersonName(entry.client_profile),
      client_profile_id: entry.client_profile_id,
      student_id: studentOf.get(entry.client_profile_id) || null,
      phone: guardian?.phone || entry.client_profile?.phone || null,
      contact_name: guardian?.phone ? formatWaitingListPersonName(guardian) : null,
      forms_status: entry.client_profile?.onboarding_status || null,
      service_id: entry.desired_service_id,
      service_name: entry.service.name,
      duration_minutes: entry.service.duration_minutes,
      notes: entry.notes || null,
      seeks_regular_slot: entry.seeks_regular_slot,
      entry_status: entry.status,
    }];
  }));
  const nameOfInstructor = new Map(instructors.map((row) => [row.id, formatWaitingListPersonName(row)]));
  for (const slot of slots) {
    slot.instructor_name = nameOfInstructor.get(slot.instructor_id) || '';
    for (const candidate of slot.candidates) {
      if (candidate.last_contact) candidate.last_contact.by = actors.get(candidate.last_contact.by) || null;
    }
  }
  return { slots, people };
}

export default async function oneOffOffers(context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST'].includes(method)) {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST' });
  }

  const adminConfig = readSupabaseAdminConfig(readEnv(context));
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) return respond(context, 401, { message: 'missing_bearer' });

  const supabase = createSupabaseAdminClient(adminConfig);
  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('one-off-offers failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  const userId = authResult.data?.user?.id;
  if (authResult.error || !userId) return respond(context, 401, { message: 'invalid_or_expired_token' });

  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);
  if (!orgId) return respond(context, 400, { message: 'invalid_org_id' });
  attachErrorTracking(context, req, supabase, { orgId, userId, metadata: { endpoint: 'one-off-offers' } });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (error) {
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, { error, metadata: { action: 'verify_membership' } });
  }
  if (!role || !isAdminOrOffice(role)) return respond(context, 403, { message: 'forbidden' });

  if (method === 'GET') {
    const startDate = normalizeString(req.query?.start_date);
    const endDate = normalizeString(req.query?.end_date);
    if (!isDateKey(startDate) || !isDateKey(endDate) || endDate < startDate || diffDays(startDate, endDate) >= MAX_DAYS) {
      return respond(context, 400, { message: 'invalid_date_range' });
    }
    const entryId = normalizeString(req.query?.entry_id);
    if (entryId && !UUID_PATTERN.test(entryId)) return respond(context, 400, { message: 'invalid_entry_id' });
    try {
      return respond(context, 200, await loadOffers(supabase, orgId, startDate, endDate, entryId));
    } catch (error) {
      return respondTracked(context, 500, { message: 'failed_to_load_one_off_offers' }, undefined, { error, metadata: { action: 'load_one_off_offers' } });
    }
  }

  // POST: what the person answered about one place.
  const entryId = normalizeString(body?.waiting_list_entry_id);
  const instructorId = normalizeString(body?.instructor_employee_id);
  const offeredStart = toInstant(body?.offered_start);
  const outcome = normalizeString(body?.outcome);
  if (!UUID_PATTERN.test(entryId)) return respond(context, 400, { message: 'invalid_entry_id' });
  if (!UUID_PATTERN.test(instructorId)) return respond(context, 400, { message: 'invalid_instructor_employee_id' });
  if (!offeredStart) return respond(context, 400, { message: 'invalid_datetime_start' });
  if (!OUTCOMES.has(outcome)) return respond(context, 400, { message: 'invalid_outcome' });
  try {
    const [entryExists, instructorExists] = await Promise.all([
      rowExistsInOrg(supabase, 'waiting_list_entries', orgId, entryId),
      rowExistsInOrg(supabase, 'Employees', orgId, instructorId),
    ]);
    if (!entryExists) return respond(context, 404, { message: 'waiting_list_entry_not_found' });
    if (!instructorExists) return respond(context, 400, { message: 'invalid_instructor_employee_id' });

    const { data, error } = await withOrgScope(supabase, 'one_off_offer_contacts', orgId)
      .insert({
        waiting_list_entry_id: entryId,
        instructor_employee_id: instructorId,
        offered_start: offeredStart.toISOString(),
        outcome,
        created_by: userId,
      })
      .select('id')
      .single();
    if (error) throw error;
    return respond(context, 201, data);
  } catch (error) {
    return respondTracked(context, 500, { message: 'failed_to_save_offer_contact' }, undefined, { error, metadata: { action: 'save_offer_contact', entry_id: entryId } });
  }
}
