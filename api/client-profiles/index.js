/* eslint-env node */
import { findIdenticalRow } from '../_shared/identical-row.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  parseRequestBody,
  readEnv,
  resolveOrgId,
  respond,
  withOrgScope,
} from '../_shared/org-bff.js';
import { todayKey } from '../_shared/local-time.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { logRecordAccess, logTenantAuditEvent, TENANT_AUDIT_RETENTION } from '../_shared/tenant-audit.js';
import {
  coerceBooleanFlag,
  coerceEmail,
  coerceIdentityNumber,
  coerceNotificationMethod,
  coerceOnboardingStatus,
  coerceBirthDate,
  coerceSafetyNote,
  coerceTags,
  validateIsraeliPhone,
} from '../_shared/student-validation.js';
import {
  createOrReuseClientProfile,
  fetchPrimaryGuardianForClientProfile,
  fetchPrimaryGuardiansByClientProfileIds,
  maskIfAnonymized,
} from '../_shared/client-profiles.js';
import { applyStatusToday, leaveClientFromDate, setClientProfileStatus, takeStatusFromPayload, withStatusToday } from '../_shared/client-status.js';
import { attachErrorTracking, respondTracked, respondTrackedError, trackErrorEvent } from '../_shared/error-events.js';
import { createActorClient } from '../_shared/history-actor.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { parseStudentSearchQuery } from '../_shared/student-search.js';

function buildDisplayName(row) {
  return [row?.first_name, row?.middle_name, row?.last_name].filter(Boolean).join(' ').trim() || 'ללא שם';
}

function mergeClientProfile(profile, studentId = null, guardian = null) {
  const masked = maskIfAnonymized(profile) || {};
  return {
    ...masked,
    full_name: buildDisplayName(masked),
    student_id: studentId || null,
    guardian: guardian || null,
    is_student: Boolean(studentId),
  };
}

function parsePagination(query) {
  const rawLimit = Number.parseInt(normalizeString(query?.limit) || '', 10);
  const rawOffset = Number.parseInt(normalizeString(query?.offset) || '', 10);
  return {
    limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 25,
    offset: Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0,
  };
}

function isPaginationRequested(query) {
  const parsed = coerceBooleanFlag(query?.pagination ?? query?.paginated, { defaultValue: false, allowUndefined: true });
  return Boolean(parsed.valid && parsed.value);
}

const LIST_KINDS = new Set(['non_student', 'student', 'all']);

/** One client as the API returns it: today's status, the student id and the primary guardian. */
async function loadClientProfile(client, orgId, clientProfileId) {
  const { data: profile, error } = await withOrgScope(client, 'client_profiles', orgId)
    .select('*')
    .eq('id', clientProfileId)
    .maybeSingle();
  if (error) throw error;
  if (!profile) return null;

  const [profileWithStatus] = await withStatusToday(client, orgId, [profile]);
  const { data: student, error: studentError } = await withOrgScope(client, 'students', orgId)
    .select('id')
    .eq('client_profile_id', clientProfileId)
    .maybeSingle();
  if (studentError) throw studentError;
  const { guardian, error: guardianError } = await fetchPrimaryGuardianForClientProfile(client, orgId, clientProfileId);
  if (guardianError) throw guardianError;
  return mergeClientProfile(profileWithStatus, student?.id || null, guardian);
}

/** The full rows of a page that list_client_profiles chose, in its order. */
async function loadClientProfilePage(client, orgId, pageRows) {
  const ids = pageRows.map((row) => row.id);
  const { data: profiles, error } = await selectInChunks(
    () => withOrgScope(client, 'client_profiles', orgId).select('*'),
    'id',
    ids,
  );
  if (error) throw error;
  const { data: guardians, error: guardiansError } = await fetchPrimaryGuardiansByClientProfileIds(client, orgId, ids);
  if (guardiansError) throw guardiansError;
  const profileById = new Map((await withStatusToday(client, orgId, profiles)).map((row) => [row.id, row]));
  return pageRows
    .filter((row) => profileById.has(row.id))
    .map((row) => mergeClientProfile(profileById.get(row.id), row.student_id, guardians.get(row.id) || null));
}

function buildUpdatePayload(body) {
  const updates = {};
  let hasAny = false;

  if (Object.prototype.hasOwnProperty.call(body, 'first_name') || Object.prototype.hasOwnProperty.call(body, 'firstName')) {
    const firstName = normalizeString(body.first_name ?? body.firstName);
    if (!firstName) return { error: 'invalid_first_name' };
    updates.first_name = firstName;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'middle_name') || Object.prototype.hasOwnProperty.call(body, 'middleName')) {
    updates.middle_name = normalizeString(body.middle_name ?? body.middleName) || null;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'last_name') || Object.prototype.hasOwnProperty.call(body, 'lastName')) {
    const lastName = normalizeString(body.last_name ?? body.lastName);
    if (!lastName) return { error: 'invalid_last_name' };
    updates.last_name = lastName;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'identity_number') || Object.prototype.hasOwnProperty.call(body, 'identityNumber')) {
    const result = coerceIdentityNumber(body.identity_number ?? body.identityNumber);
    if (!result.valid) return { error: 'invalid_identity_number' };
    updates.identity_number = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'phone')) {
    const result = validateIsraeliPhone(body.phone);
    if (!result.valid) return { error: 'invalid_phone' };
    updates.phone = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'email')) {
    const result = coerceEmail(body.email);
    if (!result.valid) return { error: 'invalid_email' };
    updates.email = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'date_of_birth') || Object.prototype.hasOwnProperty.call(body, 'dateOfBirth')) {
    const result = coerceBirthDate(body.date_of_birth ?? body.dateOfBirth);
    if (!result.valid) return { error: 'invalid_date_of_birth' };
    updates.date_of_birth = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'safety_note')) {
    const result = coerceSafetyNote(body.safety_note);
    if (!result.valid) return { error: 'invalid_safety_note' };
    updates.safety_note = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'default_notification_method') || Object.prototype.hasOwnProperty.call(body, 'defaultNotificationMethod')) {
    const result = coerceNotificationMethod(body.default_notification_method ?? body.defaultNotificationMethod);
    if (!result.valid) return { error: 'invalid_notification_method' };
    updates.default_notification_method = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
    const result = coerceTags(body.tags);
    if (!result.valid) return { error: 'invalid_tags' };
    updates.tags = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'onboarding_status') || Object.prototype.hasOwnProperty.call(body, 'onboardingStatus')) {
    const result = coerceOnboardingStatus(body.onboarding_status ?? body.onboardingStatus);
    if (!result.valid) return { error: 'invalid_onboarding_status' };
    updates.onboarding_status = result.value;
    hasAny = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'is_active') || Object.prototype.hasOwnProperty.call(body, 'isActive')) {
    const result = coerceBooleanFlag(body.is_active ?? body.isActive, { defaultValue: true, allowUndefined: false });
    if (!result.valid) return { error: 'invalid_is_active' };
    updates.is_active = Boolean(result.value);
    hasAny = true;
  }

  if (!hasAny) return { error: 'missing_updates' };
  return { updates };
}

export default async function handler(context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PATCH'].includes(method)) {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST,PATCH' });
  }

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
  const body = method === 'GET' ? parseRequestBody(null) : parseRequestBody(req);
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }
  attachErrorTracking(context, req, supabase, { orgId, userId, metadata: { endpoint: 'client-profiles' } });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('client-profiles failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTracked(context, 500, { message: 'failed_to_verify_membership' }, undefined, { error: membershipError });
  }
  const clientProfileId = normalizeString(context?.bindingData?.clientProfileId);
  if (!role || (method === 'GET' && !isAdminOrOffice(role))) {
    if (method === 'GET' && UUID_PATTERN.test(clientProfileId)) {
      await logRecordAccess(supabase, {
        orgId, userId, resourceType: 'client_profile', resourceId: clientProfileId, action: 'viewed', refusedReason: 'forbidden',
      });
    }
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'GET') {

    if (clientProfileId && UUID_PATTERN.test(clientProfileId)) {
      let profile;
      try {
        profile = await loadClientProfile(supabase, orgId, clientProfileId);
      } catch (error) {
        return respondTracked(context, 500, { message: 'failed_to_load_client_profile' }, undefined, { error });
      }
      if (!profile) return respond(context, 404, { message: 'client_profile_not_found' });
      await logRecordAccess(supabase, { orgId, userId, resourceType: 'client_profile', resourceId: clientProfileId, action: 'viewed' });
      return respond(context, 200, profile);
    }

    const paginationRequested = isPaginationRequested(req?.query);
    const { limit, offset } = parsePagination(req?.query);
    const status = normalizeString(req?.query?.status) || 'non_student';
    const segment = normalizeString(req?.query?.segment || req?.query?.kind);
    const { searchTerms } = parseStudentSearchQuery(req?.query?.search);
    if (!LIST_KINDS.has(status)) {
      return respond(context, 400, { message: 'invalid_status' });
    }

    // Filtered, searched, sorted and paged in Postgres (public.list_client_profiles).
    const { data: list, error: listError } = await supabase.rpc('list_client_profiles', {
      p_org_id: orgId,
      p_kind: status,
      p_one_time: segment === 'one_time_customers',
      p_search_terms: searchTerms,
      p_limit: paginationRequested ? limit : null,
      p_offset: paginationRequested ? offset : 0,
    });
    if (listError) {
      return respondTracked(context, 500, { message: 'failed_to_load_client_profiles' }, undefined, { error: listError });
    }

    let mergedRows;
    try {
      mergedRows = await loadClientProfilePage(supabase, orgId, list.rows);
    } catch (error) {
      return respondTracked(context, 500, { message: 'failed_to_load_client_profiles' }, undefined, { error });
    }

    if (!paginationRequested) {
      return respond(context, 200, mergedRows);
    }

    return respond(context, 200, {
      data: mergedRows,
      total: list.total,
      page_size: limit,
      page: Math.floor(offset / limit) + 1,
      offset,
      has_more: offset + mergedRows.length < list.total,
    });
  }

  if (!isAdminOrOffice(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'POST') {
    const firstName = normalizeString(body?.first_name ?? body?.firstName);
    const middleName = normalizeString(body?.middle_name ?? body?.middleName) || null;
    const lastName = normalizeString(body?.last_name ?? body?.lastName);

    if (!firstName) {
      return respond(context, 400, { message: 'invalid_first_name' });
    }
    if (!lastName) {
      return respond(context, 400, { message: 'invalid_last_name' });
    }

    const identityNumberResult = coerceIdentityNumber(body?.identity_number ?? body?.identityNumber);
    if (!identityNumberResult.valid) {
      return respond(context, 400, { message: 'invalid_identity_number' });
    }

    const phoneResult = validateIsraeliPhone(body?.phone);
    if (!phoneResult.valid) {
      return respond(context, 400, { message: 'invalid_phone' });
    }

    const emailResult = coerceEmail(body?.email);
    if (!emailResult.valid) {
      return respond(context, 400, { message: 'invalid_email' });
    }

    // A client is created to be reached: a phone or an email is required.
    if (!phoneResult.value && !emailResult.value) {
      return respond(context, 400, { message: 'missing_contact' });
    }

    const dateOfBirthResult = coerceBirthDate(body?.date_of_birth ?? body?.dateOfBirth);
    if (!dateOfBirthResult.valid) {
      return respond(context, 400, { message: 'invalid_date_of_birth' });
    }

    const safetyNoteResult = coerceSafetyNote(body?.safety_note);
    if (!safetyNoteResult.valid) {
      return respond(context, 400, { message: 'invalid_safety_note' });
    }

    const notificationMethodResult = coerceNotificationMethod(body?.default_notification_method ?? body?.defaultNotificationMethod);
    if (!notificationMethodResult.valid) {
      return respond(context, 400, { message: 'invalid_notification_method' });
    }

    // With an identity number the client is found by it. Without one, the same full name with the same
    // contact is the client that was saved a moment ago.
    if (!identityNumberResult.value) {
      try {
        const saved = await findIdenticalRow(supabase, orgId, 'client_profiles', {
          first_name: firstName, middle_name: middleName, last_name: lastName, phone: phoneResult.value, email: emailResult.value,
        }, 'id');
        if (saved) return respond(context, 409, { message: 'client_already_exists', client_profile_id: saved.id });
      } catch (lookupError) {
        return respondTracked(context, 500, { message: 'failed_to_create_client_profile' }, undefined, { error: lookupError });
      }
    }

    let result;
    try {
      result = await createOrReuseClientProfile(supabase, {
        org_id: orgId,
        first_name: firstName,
        middle_name: middleName,
        last_name: lastName,
        identity_number: identityNumberResult.value,
        phone: phoneResult.value,
        email: emailResult.value,
        date_of_birth: dateOfBirthResult.value,
        safety_note: safetyNoteResult.value,
        default_notification_method: notificationMethodResult.value || 'whatsapp',
        onboarding_status: 'not_started',
        is_active: true,
        metadata: {
          source: 'one_time_customer_manual_create',
          created_from: normalizeString(body?.created_from ?? body?.createdFrom) || 'ui',
        },
      });
    } catch (createError) {
      context.log?.error?.('client-profiles failed to create profile', {
        message: createError?.message,
        orgId,
        userId,
      });
      return respondTracked(context, 500, { message: 'failed_to_create_client_profile' }, undefined, { error: createError });
    }

    let profile;
    try {
      profile = await loadClientProfile(supabase, orgId, result.clientProfileId);
    } catch (profileError) {
      if (result.action !== 'created') {
        return respondTracked(context, 500, { message: 'failed_to_load_client_profile' }, undefined, { error: profileError });
      }
      // The client is saved. An error would invite a second attempt, and that would add the client twice.
      await trackErrorEvent(context, req, supabase, {
        status: 500, message: 'failed_to_load_client_profile', error: profileError, orgId, userId,
        metadata: { action: 'load_created_client_profile', client_profile_id: result.clientProfileId },
      });
      profile = mergeClientProfile({ ...result.afterState, is_active: true }, null, null);
    }

    try {
      await logTenantAuditEvent(supabase, {
        orgId,
        actorUserId: userId,
        eventType: result.action === 'created' ? 'client_profile.created' : 'client_profile.reused_for_one_time_customer',
        retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
        resourceType: 'client_profile',
        resourceId: result.clientProfileId,
        details: {
          origin: 'api/client-profiles',
          action: result.action,
          created_from: normalizeString(body?.created_from ?? body?.createdFrom) || 'ui',
        },
      });
    } catch (auditError) {
      context.log?.warn?.('client-profiles failed to write create audit event', {
        message: auditError?.message,
        clientProfileId: result.clientProfileId,
      });
    }

    return respond(context, result.action === 'created' ? 201 : 200, {
      ...profile,
      action: result.action,
    });
  }

  if (!clientProfileId || !UUID_PATTERN.test(clientProfileId)) {
    return respond(context, 400, { message: 'invalid_client_profile_id' });
  }

  // The client leaves from a date, or comes back today (also before the date came): one change of its
  // own, with what it did to the calendar.
  const isReturning = body?.returning === true;
  if (isReturning || Object.prototype.hasOwnProperty.call(body, 'leave_from')) {
    try {
      if (!(await rowExistsInOrg(supabase, 'client_profiles', orgId, clientProfileId))) {
        return respond(context, 404, { message: 'client_profile_not_found' });
      }
      const change = { orgId, clientProfileId, actorUserId: userId };
      const statusChange = isReturning
        ? await setClientProfileStatus(supabase, { ...change, status: 'active', effectiveDate: todayKey() })
        : await leaveClientFromDate(supabase, { ...change, effectiveDate: normalizeString(body.leave_from) });
      await logTenantAuditEvent(supabase, {
        orgId,
        actorUserId: userId,
        eventType: isReturning ? 'client_profile.returned' : 'client_profile.left',
        retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
        resourceType: 'client_profile',
        resourceId: clientProfileId,
        details: isReturning ? {} : { leave_from: normalizeString(body.leave_from) },
      });
      return respond(context, 200, { ...(await loadClientProfile(supabase, orgId, clientProfileId)), status_change: statusChange });
    } catch (leaveError) {
      if (leaveError?.code === 'invalid_status_change') return respond(context, 400, { message: leaveError.message });
      return respondTracked(context, 500, { message: 'failed_to_update_client_status' }, undefined, { error: leaveError });
    }
  }

  const normalized = buildUpdatePayload(body);
  if (normalized.error) {
    return respond(context, 400, { message: normalized.error });
  }

  const { data: beforeProfile, error: beforeError } = await withOrgScope(supabase, 'client_profiles', orgId)
    .select('*')
    .eq('id', clientProfileId)
    .maybeSingle();

  if (beforeError) return respondTracked(context, 500, { message: 'failed_to_load_client_profile' }, undefined, { error: beforeError });
  if (!beforeProfile) return respond(context, 404, { message: 'client_profile_not_found' });

  // An edit may not remove the last way to reach the client.
  const nextPhone = 'phone' in normalized.updates ? normalized.updates.phone : beforeProfile.phone;
  const nextEmail = 'email' in normalized.updates ? normalized.updates.email : beforeProfile.email;
  if ((beforeProfile.phone || beforeProfile.email) && !nextPhone && !nextEmail) {
    return respond(context, 400, { message: 'missing_contact' });
  }

  // The status is dated: a change here applies from today, through the atomic RPC.
  const { columns: columnUpdates, isActive } = takeStatusFromPayload(normalized.updates);
  const { error } = await withOrgScope(supabase, 'client_profiles', orgId)
    .update({
      ...columnUpdates,
      updated_at: new Date().toISOString(),
    })
    .eq('id', clientProfileId);

  if (error?.code === '23505') return respond(context, 409, { message: 'duplicate_identity_number' });
  if (error) return respondTracked(context, 500, { message: 'failed_to_update_client_profile' }, undefined, { error });

  try {
    await applyStatusToday(supabase, { orgId, clientProfileId, isActive, actorUserId: userId });
  } catch (statusError) {
    return respondTracked(context, 500, { message: 'failed_to_update_client_status' }, undefined, { error: statusError });
  }
  try {
    await logTenantAuditEvent(supabase, {
      orgId,
      actorUserId: userId,
      eventType: 'client_profile.updated',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'client_profile',
      resourceId: clientProfileId,
      details: {
        updated_fields: Object.keys(normalized.updates),
      },
    });
  } catch (auditError) {
    context.log?.warn?.('client-profiles failed to write tenant audit event', {
      message: auditError?.message,
      clientProfileId,
    });
  }

  try {
    return respond(context, 200, await loadClientProfile(supabase, orgId, clientProfileId));
  } catch (loadError) {
    return respondTracked(context, 500, { message: 'failed_to_load_client_profile' }, undefined, { error: loadError });
  }
}
