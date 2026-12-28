/* eslint-env node */
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminOrOffice,
  isAdminRole,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
  withUserMessage,
} from '../_shared/org-bff.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { rowsExistInOrg } from '../_shared/org-row.js';
import { parseJsonBodyWithLimit, validateInstructorCreate, validateInstructorUpdate } from '../_shared/validation.js';
import { ensureInstructorColors } from '../_shared/instructor-colors.js';
import { AUDIT_ACTIONS, AUDIT_CATEGORIES, logAuditEvent } from '../_shared/audit-log.js';
import { normalizeAvailabilityWindows, hasConfiguredAvailability } from '../_shared/instructor-availability.js';
import { logTenantAuditEvent, TENANT_AUDIT_RETENTION } from '../_shared/tenant-audit.js';
import { getAuthUserById } from '../_shared/auth-users.js';
import { buildAccountDisplayName } from '../_shared/account-profile.js';
import { refuseWhileTeaching } from '../_shared/employee-teaching.js';
import { identitySpellings } from '../_shared/student-validation.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';

const EMPLOYEE_SELECT_COLUMNS = 'id, user_id, first_name, middle_name, last_name, employee_id, identity_number, employee_type, phone, email, start_date, end_date, is_active, notes, working_days, annual_leave_days, employment_scope, metadata, instructor_types';

/** ROLE-7a: the office adds and edits instructors; whoever becomes office staff is decided by an admin. */
const refuseOfficeEmployeeType = (context) => respond(context, 403, withUserMessage({
  message: 'רק ההנהלה יכולה להגדיר עובד/ת כעובד/ת משרד.',
  code: 'office_type_requires_admin',
}));

/** The refusal when another employee of the org, active or not, already has this number or identity number; else null. */
async function refuseTakenNumbers(client, orgId, { employeeNumber, identityNumber }, exceptEmployeeId = null) {
  const checks = [
    { column: 'employee_id', values: employeeNumber ? [employeeNumber] : [], taken: 'מספר העובד כבר רשום', code: 'duplicate_employee_id' },
    { column: 'identity_number', values: identityNumber ? identitySpellings(identityNumber) : [], taken: 'תעודת הזהות כבר רשומה', code: 'duplicate_employee_identity' },
  ];
  for (const { column, values, taken, code } of checks) {
    if (values.length === 0) continue;
    const { data, error } = await withOrgScope(client, 'Employees', orgId)
      .select('id, first_name, last_name, is_active')
      .in(column, values)
      .order('id', { ascending: true })
      .limit(2);
    if (error) throw error;
    const other = (data || []).find((row) => row.id !== exceptEmployeeId);
    if (!other) continue;
    const name = [other.first_name, other.last_name].filter(Boolean).join(' ');
    return withUserMessage({
      message: `${taken} בכרטיס של ${name}${other.is_active === false ? ' (מושבת)' : ''}.`,
      code,
    });
  }
  return null;
}

/**
 * For whoever manages the team: the identity number that the linked person wrote in their own account, so
 * the screen can show that it is missing on the card or differs from it.
 */
async function withAccountIdentityNumbers(client, employees) {
  const userIds = employees.map((employee) => employee.user_id).filter(Boolean);
  if (userIds.length === 0) return employees;
  const { data, error } = await selectInChunks(() => client.from('profiles').select('id, identity_number'), 'id', userIds);
  if (error) throw error;
  const byUser = new Map((data || []).map((profile) => [profile.id, profile.identity_number || null]));
  return employees.map((employee) => ({ ...employee, account_identity_number: byUser.get(employee.user_id) ?? null }));
}

async function respondTrackedInstructorError(context, status, message, error, metadata = {}) {
  return respondTracked(context, status, { message }, undefined, {
    error,
    metadata,
    orgId: metadata.orgId || null,
    userId: metadata.userId || metadata.actorUserId || null,
  });
}

function normalizeWorkingDaysInput(value) {
  if (value === undefined) {
    return { provided: false, valid: true, value: null };
  }
  if (value === null) {
    return { provided: true, valid: true, value: null };
  }
  if (!Array.isArray(value)) {
    return { provided: true, valid: false, value: null };
  }

  const normalized = value
    .map((day) => Number(day))
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
  const unique = Array.from(new Set(normalized)).sort((left, right) => left - right);

  if (unique.length !== value.length) {
    return { provided: true, valid: false, value: null };
  }

  return { provided: true, valid: true, value: unique };
}

function normalizeServiceCapabilitiesInput(value) {
  if (value === undefined) {
    return { provided: false, valid: true, value: [] };
  }
  if (!Array.isArray(value)) {
    return { provided: true, valid: false, value: [] };
  }

  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    const serviceId = normalizeString(item?.service_id);
    if (!serviceId || seen.has(serviceId)) {
      return { provided: true, valid: false, value: [] };
    }
    seen.add(serviceId);
    const metadata = item?.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
      ? { ...item.metadata }
      : {};
    if (item?.metadata !== undefined && (typeof item.metadata !== 'object' || Array.isArray(item.metadata) || item.metadata === null)) {
      return { provided: true, valid: false, value: [] };
    }

    normalized.push({
      service_id: serviceId,
      max_students: Number.isFinite(Number(item?.max_students)) ? Math.max(1, Number(item.max_students)) : 1,
      availability_windows: [],
      metadata,
    });
  }

  for (let index = 0; index < normalized.length; index += 1) {
    const availabilityResult = normalizeAvailabilityWindows(value[index]?.availability_windows ?? value[index]?.availabilityWindows);
    if (!availabilityResult.valid) {
      return { provided: true, valid: false, value: [] };
    }
    normalized[index].availability_windows = availabilityResult.value;
  }

  return { provided: true, valid: true, value: normalized };
}

async function buildRosterQuery(client, orgId, includeInactive, includeInstructorTypes, seesTheTeam, userId) {
  const selectColumns = includeInstructorTypes
    ? EMPLOYEE_SELECT_COLUMNS
    : EMPLOYEE_SELECT_COLUMNS.replace(', instructor_types', '');

  let query = withOrgScope(client, 'Employees', orgId)
    .select(selectColumns)
    .order('first_name', { ascending: true });

  if (!includeInactive) {
    query = query.eq('is_active', true);
  }

  if (!seesTheTeam) {
    query = query.eq('user_id', userId);
  }

  return query;
}

function hasIncompleteInstructorSetup(employee, profile, capabilities) {
  const employeeType = normalizeString(employee?.employee_type).toLowerCase();
  if (employeeType !== 'instructor') {
    return false;
  }
  const capabilityRows = Array.isArray(capabilities) ? capabilities : [];
  return capabilityRows.length === 0 || capabilityRows.some((capability) => !hasConfiguredAvailability(capability?.availability_windows));
}

async function enrichEmployees({ client, orgId, employees }) {
  if (!Array.isArray(employees) || employees.length === 0) {
    return [];
  }

  const employeeIds = employees.map((employee) => employee.id);
  const [{ data: profiles }, { data: capabilities }] = await Promise.all([
    selectInChunks(
      () => withOrgScope(client, 'instructor_profiles', orgId).select('employee_id, break_time_minutes, metadata'),
      'employee_id',
      employeeIds,
    ),
    selectInChunks(
      () => withOrgScope(client, 'instructor_service_capabilities', orgId)
        .select('employee_id, service_id, max_students, availability_windows, metadata'),
      'employee_id',
      employeeIds,
    ),
  ]);

  const profileMap = new Map((profiles || []).map((profile) => [profile.employee_id, profile]));
  const capabilitiesMap = new Map();
  (capabilities || []).forEach((capability) => {
    if (!capabilitiesMap.has(capability.employee_id)) {
      capabilitiesMap.set(capability.employee_id, []);
    }
    capabilitiesMap.get(capability.employee_id).push(capability);
  });

  return employees.map((employee) => {
    const profile = profileMap.get(employee.id) || null;
    const capabilityRows = (capabilitiesMap.get(employee.id) || []).map((capability) => ({
      ...capability,
      setup_incomplete: !hasConfiguredAvailability(capability?.availability_windows),
    }));
    return {
      ...employee,
      instructor_profile: profile,
      service_capabilities: capabilityRows,
      setup_incomplete: hasIncompleteInstructorSetup(employee, profile, capabilityRows),
    };
  });
}

/** Only an owner closes or opens an admin's access, as in api/org-memberships. True when that is refused. */
async function isAdminForOwnerOnly(supabase, orgId, employeeId, actorRole) {
  if (normalizeString(actorRole).toLowerCase() === 'owner') return false;
  const employee = await withOrgScope(supabase, 'Employees', orgId).select('user_id').eq('id', employeeId).maybeSingle();
  if (employee.error) throw employee.error;
  if (!employee.data?.user_id) return false;
  const member = await supabase.from('org_memberships').select('role').eq('org_id', orgId).eq('user_id', employee.data.user_id).maybeSingle();
  if (member.error) throw member.error;
  return normalizeString(member.data?.role).toLowerCase() === 'admin';
}

/**
 * Enables or disables an employee with the access of the linked account (set_employee_active). The
 * answer goes to the screen: 'owner_kept' means that an owner's access stays open.
 */
async function setEmployeeActive(supabase, orgId, employeeId, isActive) {
  const { data, error } = await supabase.rpc('set_employee_active', {
    p_org_id: orgId,
    p_employee_id: employeeId,
    p_is_active: isActive,
  });
  if (error) throw error;
  return data;
}

async function fetchUnlinkedMembers({ supabase, orgId, enrichedEmployees }) {
  const employeeUserIds = new Set(enrichedEmployees.map((employee) => employee.user_id).filter(Boolean));

  const { data: memberships, error: membershipError } = await supabase
    .from('org_memberships')
    .select('user_id, role')
    .eq('org_id', orgId)
    .eq('is_active', true);

  if (membershipError) {
    throw membershipError;
  }

  const missingMembers = (memberships || []).filter((membership) => !employeeUserIds.has(membership.user_id));
  let profiles = [];

  if (missingMembers.length > 0) {
    const { data: profileRows, error: profileError } = await selectInChunks(
      () => supabase.from('profiles').select('id, first_name, last_name'),
      'id',
      missingMembers.map((member) => member.user_id),
    );
    if (profileError) throw profileError;
    profiles = profileRows;
  }

  const profileMap = new Map(profiles.map((profile) => [profile.id, profile]));

  return missingMembers.map((member) => ({
    user_id: member.user_id,
    role: member.role,
    profile: (() => {
      const profile = profileMap.get(member.user_id) || null;
      return profile
        ? { ...profile, full_name: buildAccountDisplayName({ profile }) || null }
        : null;
    })(),
  }));
}

async function writeServiceCapabilities(client, orgId, instructorId, serviceCapabilities) {
  const normalizedCapabilities = Array.isArray(serviceCapabilities) ? serviceCapabilities : [];
  const { data: previousRows, error: previousError } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
    .select('employee_id, service_id, max_students, availability_windows, metadata')
    .eq('employee_id', instructorId);

  if (previousError) {
    throw previousError;
  }

  const previousCapabilities = Array.isArray(previousRows) ? previousRows : [];
  const nextPayload = normalizedCapabilities.map((capability) => ({
    employee_id: instructorId,
    service_id: capability.service_id,
    max_students: capability.max_students || 1,
    availability_windows: capability.availability_windows || [],
    metadata: capability.metadata || {},
  }));

  const rollbackToPrevious = async () => {
    const previousPayload = previousCapabilities.map((capability) => ({
      employee_id: instructorId,
      service_id: capability.service_id,
      max_students: capability.max_students || 1,
      availability_windows: capability.availability_windows || [],
      metadata: capability.metadata || {},
    }));

    if (previousPayload.length > 0) {
      const { error: restoreError } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
        .upsert(previousPayload, { onConflict: 'org_id,employee_id,service_id' });
      if (restoreError) {
        throw restoreError;
      }
    }

    const previousServiceIds = previousCapabilities
      .map((capability) => capability.service_id)
      .filter(Boolean);
    const previousServiceSet = new Set(previousServiceIds);
    const restoredRowsToDelete = normalizedCapabilities
      .map((capability) => capability.service_id)
      .filter((serviceId) => serviceId && !previousServiceSet.has(serviceId));

    if (restoredRowsToDelete.length > 0) {
      const { error: cleanupError } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
        .delete()
        .eq('employee_id', instructorId)
        .in('service_id', restoredRowsToDelete);
      if (cleanupError) {
        throw cleanupError;
      }
    }
  };

  try {
    if (nextPayload.length > 0) {
      const { error: upsertError } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
        .upsert(nextPayload, { onConflict: 'org_id,employee_id,service_id' });

      if (upsertError) {
        throw upsertError;
      }
    }

    const nextServiceIds = nextPayload
      .map((capability) => capability.service_id)
      .filter(Boolean);
    const nextServiceSet = new Set(nextServiceIds);
    const removedServiceIds = previousCapabilities
      .map((capability) => capability.service_id)
      .filter((serviceId) => serviceId && !nextServiceSet.has(serviceId));

    if (removedServiceIds.length > 0) {
      const { error: deleteError } = await withOrgScope(client, 'instructor_service_capabilities', orgId)
        .delete()
        .eq('employee_id', instructorId)
        .in('service_id', removedServiceIds);
      if (deleteError) {
        throw deleteError;
      }
    }
  } catch (error) {
    try {
      await rollbackToPrevious();
    } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

async function writeTenantAudit(context, client, params) {
  try {
    await logTenantAuditEvent(client, params);
  } catch (error) {
    context.log?.warn?.('instructors failed to write tenant audit', {
      message: error?.message,
      eventType: params?.eventType,
      resourceType: params?.resourceType,
      resourceId: params?.resourceId,
    });
  }
}

export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('instructors missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('instructors missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig, {
    global: { headers: { 'Cache-Control': 'no-store' } },
  });

  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('instructors failed to validate token', { message: error?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  const body = parseJsonBodyWithLimit(req, 96 * 1024, { mode: 'observe', context, endpoint: 'instructors' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  attachErrorTracking(context, req, supabase, {
    orgId,
    userId,
    metadata: { endpoint: 'instructors' },
  });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('instructors failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTrackedInstructorError(context, 500, 'failed_to_verify_membership', membershipError, {
      action: 'ensure_membership',
      orgId,
      userId,
    });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  // The office manages the employees. What opens or closes an account stays with an admin: linking a
  // user, and enabling or disabling an employee.
  const isAdmin = isAdminRole(role);
  const canManage = isAdminOrOffice(role);

  if (method === 'GET') {
    const colorResult = await ensureInstructorColors(supabase, {
      context,
      orgId,
      table: 'Employees',
      columns: 'id, metadata',
    });
    if (colorResult?.error) {
      context.log?.error?.('instructors failed to ensure color assignments', { message: colorResult.error.message });
    }

    const includeInactive = normalizeString(req?.query?.include_inactive).toLowerCase() === 'true';
    const includeUnlinkedMembers = normalizeString(req?.query?.include_unlinked_members).toLowerCase() === 'true';

    let rosterResult = await buildRosterQuery(supabase, orgId, includeInactive, true, canManage, userId);
    if (rosterResult.error && rosterResult.error?.code === '42703') {
      rosterResult = await buildRosterQuery(supabase, orgId, includeInactive, false, canManage, userId);
    }

    if (rosterResult.error) {
      context.log?.error?.('instructors failed to fetch roster', { message: rosterResult.error.message });
      return respondTrackedInstructorError(context, 500, 'failed_to_load_instructors', rosterResult.error, {
        action: 'load_instructors',
        orgId,
        userId,
        table: 'Employees',
        operation: 'select',
        includeInactive,
      });
    }

    const employees = Array.isArray(rosterResult.data) ? rosterResult.data : [];
    let enrichedEmployees = await enrichEmployees({ client: supabase, orgId, employees });
    if (canManage) {
      try {
        enrichedEmployees = await withAccountIdentityNumbers(supabase, enrichedEmployees);
      } catch (profilesError) {
        return respondTrackedInstructorError(context, 500, 'failed_to_load_instructors', profilesError, {
          action: 'load_account_identity_numbers', orgId, userId, table: 'profiles', operation: 'select',
        });
      }
    }

    if (includeUnlinkedMembers) {
      if (!isAdmin) {
        return respond(context, 403, { message: 'forbidden' });
      }

      try {
        const unlinkedMembers = await fetchUnlinkedMembers({ supabase, orgId, enrichedEmployees });
        return respond(context, 200, {
          employees: enrichedEmployees,
          unlinked_members: unlinkedMembers,
        });
      } catch (error) {
        context.log?.error?.('instructors failed to load unlinked members', { message: error.message });
        return respondTrackedInstructorError(context, 500, 'failed_to_load_org_members', error, {
          action: 'load_unlinked_members',
          orgId,
          userId,
        });
      }
    }

    return respond(context, 200, enrichedEmployees);
  }

  if (method === 'POST') {
    if (!canManage) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const validation = validateInstructorCreate(body);
    if (validation.error) {
      return respond(context, 400, { message: validation.error });
    }
    if (validation.userId && !isAdmin) {
      return respond(context, 403, { message: 'linking_an_account_requires_admin' });
    }
    if (validation.employeeType && validation.employeeType !== 'instructor' && !isAdmin) {
      return refuseOfficeEmployeeType(context);
    }

    const workingDaysInput = normalizeWorkingDaysInput(body?.working_days);
    if (!workingDaysInput.valid) {
      return respond(context, 400, { message: 'invalid_working_days' });
    }

    const serviceCapabilitiesInput = normalizeServiceCapabilitiesInput(body?.service_capabilities);
    if (!serviceCapabilitiesInput.valid) {
      return respond(context, 400, { message: 'invalid_service_capabilities' });
    }
    try {
      if (!await rowsExistInOrg(supabase, 'Services', orgId, serviceCapabilitiesInput.value.map((capability) => capability.service_id))) {
        return respond(context, 400, { message: 'invalid_service_id' });
      }
    } catch (referenceError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_check_services', error: referenceError, orgId });
    }

    if (validation.userId) {
      const { data: membership, error: membershipError } = await supabase
        .from('org_memberships')
        .select('user_id')
        .eq('org_id', orgId)
        .eq('user_id', validation.userId)
        .eq('is_active', true)
        .maybeSingle();

      if (membershipError) {
        context.log?.error?.('instructors failed to verify target membership', { message: membershipError.message });
        return respondTrackedInstructorError(context, 500, 'failed_to_verify_target_membership', membershipError, {
          action: 'verify_target_membership',
          orgId,
          userId,
          targetUserId: validation.userId,
          table: 'org_memberships',
          operation: 'select',
        });
      }

      if (!membership) {
        return respond(context, 400, { message: 'user_not_in_organization' });
      }
    }

    let profileName = '';
    let profileEmail = '';
    if (validation.userId) {
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id, first_name, last_name')
          .eq('id', validation.userId)
          .maybeSingle();
        const authUser = await getAuthUserById(supabase, validation.userId);
        profileName = buildAccountDisplayName({
          profile,
          authUser,
          email: authUser?.email,
        });
        profileEmail = normalizeString(authUser?.email).toLowerCase();
      } catch {
        // Best-effort only.
      }
    }

    const nameParts = profileName ? profileName.split(' ') : [];
    const fallbackFirst = nameParts[0] || validation.email || profileEmail || 'משתמש';
    const fallbackLast = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '';

    const employeeType = validation.employeeType || 'instructor';
    const hasAnnualLeaveDaysInput =
      Object.prototype.hasOwnProperty.call(body, 'annual_leave_days') ||
      Object.prototype.hasOwnProperty.call(body, 'annualLeaveDays');
    const insertPayload = {
      ...(validation.userId ? { user_id: validation.userId } : {}),
      first_name: validation.firstName || fallbackFirst,
      middle_name: validation.middleName || (nameParts.length > 2 ? nameParts.slice(1, -1).join(' ') : null),
      last_name: validation.lastName || fallbackLast || (validation.isManual ? '' : validation.userId),
      employee_id: validation.employeeId || null,
      identity_number: validation.identityNumber,
      employee_type: employeeType,
      email: validation.email || profileEmail || null,
      phone: validation.phone || null,
      start_date: validation.startDate,
      is_active: true,
      notes: validation.notes || null,
      working_days: workingDaysInput.value,
      employment_scope: validation.employmentScope || null,
    };
    if (hasAnnualLeaveDaysInput) {
      insertPayload.annual_leave_days = validation.annualLeaveDays;
    }

    try {
      const refusal = await refuseTakenNumbers(supabase, orgId, { employeeNumber: validation.employeeId, identityNumber: validation.identityNumber });
      if (refusal) return respond(context, 409, refusal);
    } catch (numberError) {
      return respondTrackedInstructorError(context, 500, 'failed_to_save_instructor', numberError, {
        action: 'check_employee_number', orgId, userId, table: 'Employees', operation: 'select',
      });
    }

    const { data, error } = await withOrgScope(supabase, 'Employees', orgId)
      .insert(insertPayload)
      .select(EMPLOYEE_SELECT_COLUMNS)
      .single();

    if (error) {
      context.log?.error?.('instructors failed to insert employee', { message: error.message });
      return respondTrackedInstructorError(context, 500, 'failed_to_save_instructor', error, {
        action: 'create_employee',
        orgId,
        userId,
        table: 'Employees',
        operation: 'insert',
        employeeType,
      });
    }

    // A card without its services or break time would also refuse the next attempt: its number is taken.
    const removeCreatedEmployee = async () => {
      for (const [table, column] of [['instructor_profiles', 'employee_id'], ['Employees', 'id']]) {
        const { error: removeError } = await withOrgScope(supabase, table, orgId).delete().eq(column, data.id);
        if (removeError) {
          context.log?.error?.('instructors failed to remove an employee that was not fully saved', { table, message: removeError.message, instructorId: data.id });
          return;
        }
      }
    };

    if (employeeType === 'instructor' && body?.break_time_minutes !== undefined) {
      const profilePayload = { employee_id: data.id };
      if (body?.break_time_minutes !== undefined) {
        profilePayload.break_time_minutes = body.break_time_minutes;
      }

      const { error: profileError } = await withOrgScope(supabase, 'instructor_profiles', orgId)
        .upsert(profilePayload, { onConflict: 'employee_id' });

      if (profileError) {
        context.log?.error?.('instructors failed to create instructor profile', { message: profileError.message });
        await removeCreatedEmployee();
        return respondTrackedInstructorError(context, 500, 'failed_to_save_instructor_profile', profileError, {
          action: 'create_instructor_profile',
          orgId,
          userId,
          instructorId: data.id,
          table: 'instructor_profiles',
          operation: 'upsert',
        });
      }
    }

    if (employeeType === 'instructor' && serviceCapabilitiesInput.provided) {
      try {
        await writeServiceCapabilities(supabase, orgId, data.id, serviceCapabilitiesInput.value);
        await writeTenantAudit(context, supabase, {
          orgId,
          actorUserId: userId,
          eventType: 'instructor.service_capabilities.updated',
          retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
          resourceType: 'employee',
          resourceId: data.id,
          details: {
            origin: 'api/instructors',
            service_ids: serviceCapabilitiesInput.value.map((capability) => capability.service_id),
            action: 'create',
          },
        });
      } catch (serviceError) {
        context.log?.error?.('instructors failed to save instructor services', { message: serviceError.message });
        await removeCreatedEmployee();
        return respondTrackedInstructorError(context, 500, 'failed_to_save_service_capabilities', serviceError, {
          action: 'create_service_capabilities',
          orgId,
          userId,
          instructorId: data.id,
          table: 'instructor_service_capabilities',
          operation: 'write',
          rollbackFailed: Boolean(serviceError?.rollbackError),
        });
      }
    }

    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      userRole: role,
      actionType: AUDIT_ACTIONS.INSTRUCTOR_CREATED,
      actionCategory: AUDIT_CATEGORIES.INSTRUCTORS,
      resourceType: 'instructor',
      resourceId: data.id,
      details: {
        employee_type: data.employee_type,
      },
    });

    const [enriched] = await enrichEmployees({ client: supabase, orgId, employees: [data] });
    return respond(context, 200, enriched || data);
  }

  if (method === 'PUT') {
    const { data: orgSettings, error: permError } = await supabase
      .from('organizations')
      .select('permissions')
      .eq('id', orgId)
      .maybeSingle();

    if (permError) {
      context.log?.error?.('instructors failed to load permissions', { message: permError.message });
      return respondTrackedInstructorError(context, 500, 'failed_to_load_permissions', permError, {
        action: 'load_org_permissions',
        orgId,
        userId,
        table: 'organizations',
        operation: 'select',
      });
    }

    let permissions = orgSettings?.permissions;
    if (typeof permissions === 'string') {
      try {
        permissions = JSON.parse(permissions);
      } catch {
        permissions = {};
      }
    }
    if (!permissions || typeof permissions !== 'object') {
      permissions = {};
    }

    const validation = validateInstructorUpdate(body, permissions);
    if (validation.error) {
      return respond(context, 400, { message: validation.error });
    }

    const instructorId = validation.instructorId;
    const updates = { ...validation.updates };
    const workingDaysInput = normalizeWorkingDaysInput(body?.working_days);
    const serviceCapabilitiesInput = normalizeServiceCapabilitiesInput(body?.service_capabilities);

    if (!workingDaysInput.valid) {
      return respond(context, 400, { message: 'invalid_working_days' });
    }
    if (!serviceCapabilitiesInput.valid) {
      return respond(context, 400, { message: 'invalid_service_capabilities' });
    }
    try {
      if (!await rowsExistInOrg(supabase, 'Services', orgId, serviceCapabilitiesInput.value.map((capability) => capability.service_id))) {
        return respond(context, 400, { message: 'invalid_service_id' });
      }
    } catch (referenceError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_check_services', error: referenceError, orgId });
    }

    const { data: existingEmployee, error: fetchError } = await withOrgScope(supabase, 'Employees', orgId)
      .select('*')
      .eq('id', instructorId)
      .maybeSingle();

    if (fetchError) {
      context.log?.error?.('instructors failed to fetch existing employee', { message: fetchError.message, instructorId });
      return respondTrackedInstructorError(context, 500, 'failed_to_fetch_instructor', fetchError, {
        action: 'fetch_existing_employee',
        orgId,
        userId,
        instructorId,
        table: 'Employees',
        operation: 'select',
      });
    }
    if (!existingEmployee) {
      return respond(context, 404, { message: 'instructor_not_found' });
    }

    const isSelf = existingEmployee.user_id === userId;
    if (!canManage) {
      // Anyone else changes only their own answer bank for the session reports.
      const ownAnswersOnly = Object.keys(updates).every((key) => key === '__metadata_custom_preanswers')
        && !workingDaysInput.provided && !serviceCapabilitiesInput.provided && body?.break_time_minutes === undefined;
      if (!isSelf || !ownAnswersOnly) {
        return respond(context, 403, { message: 'forbidden' });
      }
    } else if (!isAdmin && Object.prototype.hasOwnProperty.call(updates, 'is_active')) {
      return respond(context, 403, { message: 'account_access_requires_admin' });
    }

    const existingMetadata = existingEmployee.metadata && typeof existingEmployee.metadata === 'object'
      ? existingEmployee.metadata
      : {};
    const metadataPatch = updates.__metadata_custom_preanswers;
    if (metadataPatch) {
      delete updates.__metadata_custom_preanswers;
      updates.metadata = {
        ...existingMetadata,
        custom_preanswers: metadataPatch,
      };
    }

    const targetEmployeeType = normalizeString(updates.employee_type ?? existingEmployee.employee_type).toLowerCase();
    const existingEmployeeType = normalizeString(existingEmployee.employee_type).toLowerCase();
    if (!isAdmin && updates.employee_type !== undefined && targetEmployeeType !== existingEmployeeType && targetEmployeeType !== 'instructor') {
      return refuseOfficeEmployeeType(context);
    }
    if (existingEmployeeType === 'instructor' && targetEmployeeType !== 'instructor') {
      try {
        const linkedRole = existingEmployee.user_id ? await ensureMembership(supabase, orgId, existingEmployee.user_id) : null;
        if (linkedRole && !isAdminOrOffice(linkedRole)) {
          return respond(context, 409, withUserMessage({
            message: 'מי שבהרשאת הדרכה תמיד מעביר/ה שיעורים. כדי לשנות, יש להחליף קודם את ההרשאה למשרד או לניהול.',
            code: 'instructor_role_teaches',
          }));
        }
        const refusal = await refuseWhileTeaching(supabase, orgId, instructorId);
        if (refusal) return respond(context, 409, refusal);
      } catch (teachingError) {
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor', teachingError, {
          action: 'check_teaching', orgId, userId, instructorId,
        });
      }
    }
    const isRoleConversionToInstructor = existingEmployeeType !== 'instructor' && targetEmployeeType === 'instructor';

    if (isRoleConversionToInstructor) {
      if (!serviceCapabilitiesInput.provided || serviceCapabilitiesInput.value.length === 0) {
        return respond(context, 400, { message: 'instructor_service_capabilities_required' });
      }
    }

    const nextStartDate = updates.start_date === undefined ? existingEmployee.start_date : updates.start_date;
    const nextEndDate = updates.end_date === undefined ? existingEmployee.end_date : updates.end_date;
    if ((updates.start_date !== undefined || updates.end_date !== undefined) && nextStartDate && nextEndDate && nextEndDate < nextStartDate) {
      return respond(context, 400, { message: 'תאריך הסיום מוקדם מתאריך ההתחלה.', code: 'end_date_before_start_date' });
    }

    // Working days are set for every employee type (they decide which leave table applies).
    if (workingDaysInput.provided) {
      updates.working_days = workingDaysInput.value;
    } else if (Object.prototype.hasOwnProperty.call(updates, 'working_days')) {
      delete updates.working_days;
    }

    if (Object.keys(updates).length === 0 && !workingDaysInput.provided && !serviceCapabilitiesInput.provided && body?.break_time_minutes === undefined) {
      return respond(context, 400, { message: 'no_updates_provided' });
    }

    const changedFields = [];
    for (const [key, value] of Object.entries(updates)) {
      const previous = existingEmployee[key] === undefined ? null : existingEmployee[key];
      const next = value === undefined ? null : value;
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        changedFields.push(key);
      }
    }

    // Enabling or disabling also changes the access of the linked account, so it has its own write.
    const { is_active: nextIsActive } = updates;
    delete updates.is_active;
    // Before any write, so a refusal saves nothing.
    if (changedFields.includes('is_active')) {
      try {
        if (await isAdminForOwnerOnly(supabase, orgId, instructorId, role)) {
          return respond(context, 403, { message: 'admin_access_requires_owner' });
        }
      } catch (roleError) {
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor', roleError, {
          action: 'check_admin_access', orgId, userId, instructorId,
        });
      }
    }

    if (changedFields.includes('employee_id') || changedFields.includes('identity_number')) {
      try {
        const refusal = await refuseTakenNumbers(supabase, orgId, {
          employeeNumber: changedFields.includes('employee_id') ? updates.employee_id : null,
          identityNumber: changedFields.includes('identity_number') ? updates.identity_number : null,
        }, instructorId);
        if (refusal) return respond(context, 409, refusal);
      } catch (numberError) {
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor', numberError, {
          action: 'check_employee_number', orgId, userId, instructorId, table: 'Employees', operation: 'select',
        });
      }
    }

    if (Object.keys(updates).length > 0) {
      const { data, error } = await withOrgScope(supabase, 'Employees', orgId)
        .update(updates)
        .eq('id', instructorId)
        .select(EMPLOYEE_SELECT_COLUMNS)
        .maybeSingle();

      if (error) {
        context.log?.error?.('instructors failed to update employee', { message: error.message, instructorId });
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor', error, {
          action: 'update_employee',
          orgId,
          userId,
          instructorId,
          table: 'Employees',
          operation: 'update',
          changedFields,
        });
      }
      if (!data) {
        return respond(context, 404, { message: 'instructor_not_found' });
      }
    }

    let accountAccess = null;
    if (typeof nextIsActive === 'boolean') {
      try {
        accountAccess = await setEmployeeActive(supabase, orgId, instructorId, nextIsActive);
      } catch (activeError) {
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor', activeError, {
          action: 'set_employee_active',
          orgId,
          userId,
          instructorId,
        });
      }
      if (accountAccess === 'not_found') {
        return respond(context, 404, { message: 'instructor_not_found' });
      }
    }

    if (targetEmployeeType === 'instructor' && body?.break_time_minutes !== undefined) {
      const profilePayload = { employee_id: instructorId };
      if (body?.break_time_minutes !== undefined) {
        profilePayload.break_time_minutes = body.break_time_minutes;
      }

      const { error: profileError } = await withOrgScope(supabase, 'instructor_profiles', orgId)
        .upsert(profilePayload, { onConflict: 'employee_id' });

      if (profileError) {
        context.log?.error?.('instructors failed to upsert instructor profile', { message: profileError.message, instructorId });
        return respondTrackedInstructorError(context, 500, 'failed_to_update_instructor_profile', profileError, {
          action: 'update_instructor_profile',
          orgId,
          userId,
          instructorId,
          table: 'instructor_profiles',
          operation: 'upsert',
        });
      }
      changedFields.push('instructor_profile');
    }

    if (serviceCapabilitiesInput.provided) {
      try {
        const { data: previousCapabilities } = await withOrgScope(supabase, 'instructor_service_capabilities', orgId)
          .select('employee_id, service_id, max_students, availability_windows, metadata')
          .eq('employee_id', instructorId);
        await writeServiceCapabilities(supabase, orgId, instructorId, serviceCapabilitiesInput.value);
        changedFields.push('service_capabilities');
        await writeTenantAudit(context, supabase, {
          orgId,
          actorUserId: userId,
          eventType: 'instructor.service_capabilities.updated',
          retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
          resourceType: 'employee',
          resourceId: instructorId,
          details: {
            origin: 'api/instructors',
            previous_service_ids: (previousCapabilities || []).map((capability) => capability.service_id),
            service_ids: serviceCapabilitiesInput.value.map((capability) => capability.service_id),
            action: 'update',
          },
        });
      } catch (serviceError) {
        context.log?.error?.('instructors failed to update service capabilities', { message: serviceError.message, instructorId });
        if (serviceError?.rollbackError) {
          context.log?.error?.('instructors failed to rollback service capabilities', {
            message: serviceError.rollbackError.message,
            instructorId,
          });
          return respondTrackedInstructorError(context, 500, 'failed_to_restore_service_capabilities', serviceError.rollbackError, {
            action: 'rollback_service_capabilities',
            orgId,
            userId,
            instructorId,
            table: 'instructor_service_capabilities',
            operation: 'rollback',
            originalError: serviceError?.message || null,
          });
        }
        return respondTrackedInstructorError(context, 500, 'failed_to_update_service_capabilities', serviceError, {
          action: 'update_service_capabilities',
          orgId,
          userId,
          instructorId,
          table: 'instructor_service_capabilities',
          operation: 'write',
        });
      }
    }

    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      userRole: role,
      actionType: AUDIT_ACTIONS.INSTRUCTOR_UPDATED,
      actionCategory: AUDIT_CATEGORIES.INSTRUCTORS,
      resourceType: 'instructor',
      resourceId: instructorId,
      details: {
        updated_fields: Array.from(new Set(changedFields)),
        ...(accountAccess ? { is_active: nextIsActive, account_access: accountAccess } : {}),
      },
    });

    const [{ data: refreshedEmployee, error: refreshedEmployeeError }] = await Promise.all([
      withOrgScope(supabase, 'Employees', orgId)
        .select(EMPLOYEE_SELECT_COLUMNS)
        .eq('id', instructorId)
        .maybeSingle(),
    ]);

    if (refreshedEmployeeError || !refreshedEmployee) {
      context.log?.error?.('instructors failed to refresh employee after update', {
        message: refreshedEmployeeError?.message,
        instructorId,
      });
      return respondTrackedInstructorError(
        context,
        500,
        'failed_to_refresh_instructor',
        refreshedEmployeeError || new Error('missing refreshed employee'),
        {
          action: 'refresh_employee_after_update',
          orgId,
          userId,
          instructorId,
          table: 'Employees',
          operation: 'select',
        },
      );
    }

    const [enriched] = await enrichEmployees({ client: supabase, orgId, employees: [refreshedEmployee] });
    return respond(context, 200, {
      ...(enriched || refreshedEmployee),
      ...(accountAccess ? { account_access: accountAccess } : {}),
    });
  }

  if (method === 'DELETE') {
    if (!isAdmin) {
      return respond(context, 403, { message: 'forbidden' });
    }

    const instructorId = normalizeString(body?.id || body?.instructor_id || body?.instructorId || '');
    if (!instructorId) {
      return respond(context, 400, { message: 'missing_instructor_id' });
    }

    let accountAccess;
    let data = null;
    let error = null;
    try {
      if (await isAdminForOwnerOnly(supabase, orgId, instructorId, role)) {
        return respond(context, 403, { message: 'admin_access_requires_owner' });
      }
      accountAccess = await setEmployeeActive(supabase, orgId, instructorId, false);
      if (accountAccess !== 'not_found') {
        ({ data, error } = await withOrgScope(supabase, 'Employees', orgId)
          .select(EMPLOYEE_SELECT_COLUMNS)
          .eq('id', instructorId)
          .maybeSingle());
      }
    } catch (disableError) {
      error = disableError;
    }

    if (error) {
      context.log?.error?.('instructors failed to disable instructor', { message: error.message, instructorId });
      return respondTrackedInstructorError(context, 500, 'failed_to_disable_instructor', error, {
        action: 'disable_employee',
        orgId,
        userId,
        instructorId,
        table: 'Employees',
        operation: 'update',
      });
    }
    if (!data) {
      return respond(context, 404, { message: 'instructor_not_found' });
    }

    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      userRole: role,
      actionType: AUDIT_ACTIONS.INSTRUCTOR_UPDATED,
      actionCategory: AUDIT_CATEGORIES.INSTRUCTORS,
      resourceType: 'instructor',
      resourceId: instructorId,
      details: {
        updated_fields: ['is_active'],
        is_active: false,
        account_access: accountAccess,
      },
    });

    return respond(context, 200, { ...data, account_access: accountAccess });
  }

  return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST,PUT,DELETE' });
}
