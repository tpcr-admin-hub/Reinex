/* eslint-env node */
import { todayKey } from '../_shared/local-time.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureMembership,
  isAdminOrOffice,
  normalizeNullableId,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import { normalizeDayToken, daySortValue } from '../_shared/day-of-week.js';
import { parseStudentSearchQuery } from '../_shared/student-search.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import {
  buildRosterRpcParams,
  buildScheduleMapFromRoster,
  loadStudentsRoster,
  readInstructorsCanViewInactiveStudents,
} from '../_shared/students-roster.js';
import { fetchStudentIdsForSignedInInstructor } from '../_shared/instructor-student-scope.js';
import { withoutStudentMoney } from '../_shared/member-view.js';
import {
  coerceBooleanFlag,
  coerceIdentityNumber,
  coerceOptionalText,
  coerceTags,
  coerceEmail,
  validateIsraeliPhone,
  coerceBirthDate,
  coerceSafetyNote,
  coerceNotificationMethod,
  coerceOptionalNumeric,
  coerceOptionalJsonb,
  coerceOnboardingStatus,
} from '../_shared/student-validation.js';
import {
  findClientProfileByIdentityNumber,
  fetchPrimaryGuardianForClientProfile,
  fetchPrimaryGuardiansByClientProfileIds,
  buildClientProfileDisplayName,
  maskIfAnonymized,
} from '../_shared/client-profiles.js';
import { attachErrorTracking, respondTracked, respondTrackedError } from '../_shared/error-events.js';
import {
  leaveClientFromDate,
  setClientProfileStatus,
  withStatusToday,
} from '../_shared/client-status.js';
import {
  validateClientPriceVersion,
  withClientPriceToday,
} from '../_shared/client-price.js';
import { createActorClient } from '../_shared/history-actor.js';
import { logRecordAccess } from '../_shared/tenant-audit.js';

const CLIENT_PROFILE_FIELD_NAMES = new Set([
  'first_name',
  'middle_name',
  'last_name',
  'identity_number',
  'date_of_birth',
  'safety_note',
  'phone',
  'email',
  'default_notification_method',
  'tags',
  'onboarding_status',
]);

/** The text the client reads for each refused field. A code that is not listed is returned as it is. */
const VALIDATION_MESSAGES = {
  missing_first_name: 'missing first name',
  missing_last_name: 'missing last name',
  missing_identity_number: 'missing identity number',
  invalid_identity_number: 'invalid identity number',
  phone_required_without_guardian: 'phone required when no guardian is connected',
  invalid_phone: 'invalid phone',
  invalid_email: 'invalid email',
  invalid_guardian_id: 'invalid guardian id',
  guardian_relationship_required: 'guardian relationship is required when linking a guardian',
  invalid_guardian_relationship: 'invalid guardian relationship',
  invalid_date_of_birth: 'invalid date of birth',
  invalid_safety_note: 'invalid safety note',
  invalid_notification_method: 'invalid notification method',
  invalid_special_rate: 'invalid special rate',
  invalid_medical_flags: 'invalid medical flags',
  invalid_onboarding_status: 'invalid onboarding status',
  invalid_notes: 'invalid notes',
  invalid_notes_internal: 'invalid internal notes',
  invalid_tags: 'invalid tags',
  invalid_is_active: 'invalid is_active flag',
  missing_updates: 'no updatable fields provided',
};

function respondStudentsListError(context, status, message, error, metadata = {}) {
  return respondTracked(context, status, { message }, undefined, {
    error,
    metadata,
  });
}

/** The later of two database timestamps, as the database wrote it (Date would drop the microseconds). */
function laterTimestamp(left, right) {
  if (!left || !right) return left || right || null;
  const key = (value) => {
    const [, seconds, fraction = ''] = /^(.{19})(?:\.(\d+))?/.exec(String(value)) || [];
    return `${seconds}.${fraction.padEnd(6, '0')}`;
  };
  return key(left) >= key(right) ? left : right;
}

function mergeStudentWithClientProfile(studentRow, clientProfileRow, guardian = null) {
  const student = { ...studentRow };
  delete student.pii_encrypted_data;
  delete student.create_request_id;
  const profile = maskIfAnonymized(clientProfileRow) || {};

  return {
    ...student,
    // The version of everything the edit form shows: update_student compares with the same value.
    updated_at: laterTimestamp(student.updated_at, profile.updated_at),
    client_profile_id: profile.id || student.client_profile_id || null,
    first_name: profile.first_name ?? student.first_name ?? '',
    middle_name: profile.middle_name ?? student.middle_name ?? null,
    last_name: profile.last_name ?? student.last_name ?? '',
    full_name: buildClientProfileDisplayName(profile.id ? profile : student),
    identity_number: profile.identity_number ?? student.identity_number ?? null,
    date_of_birth: profile.date_of_birth ?? student.date_of_birth ?? null,
    safety_note: profile.safety_note ?? null,
    phone: profile.phone ?? student.phone ?? null,
    email: profile.email ?? student.email ?? null,
    default_notification_method: profile.default_notification_method ?? student.default_notification_method ?? 'whatsapp',
    tags: Array.isArray(profile.tags) ? profile.tags : [],
    onboarding_status: profile.onboarding_status ?? 'not_started',
    is_active: profile.is_active !== false,
    status_next: profile.status_next || null,
    status_next_on: profile.status_next_on || null,
    special_rate: profile.special_rate ?? null,
    special_rate_next: profile.special_rate_next ?? null,
    special_rate_next_on: profile.special_rate_next_on || null,
    client_profile: profile.id
      ? {
          id: profile.id,
          first_name: profile.first_name,
          middle_name: profile.middle_name,
          last_name: profile.last_name,
          full_name: buildClientProfileDisplayName(profile),
          identity_number: profile.identity_number,
          date_of_birth: profile.date_of_birth,
          safety_note: profile.safety_note ?? null,
          phone: profile.phone,
          email: profile.email,
          default_notification_method: profile.default_notification_method || 'whatsapp',
          tags: Array.isArray(profile.tags) ? profile.tags : [],
          onboarding_status: profile.onboarding_status || 'not_started',
          is_active: profile.is_active !== false,
          metadata: profile.metadata || null,
        }
      : null,
    guardian: guardian || null,
  };
}

function buildRegularPaymentSource() {
  return {
    type: 'regular',
    label: 'תשלום רגיל',
    provider_name: null,
    active_authorization_count: 0,
  };
}

function isDateInAuthorizationRange(row, dateString) {
  const target = normalizeString(dateString);
  const validFrom = normalizeString(row?.valid_from);
  const expiresAt = normalizeString(row?.expires_at);
  if (target && validFrom && validFrom > target) return false;
  if (target && expiresAt && expiresAt < target) return false;
  return true;
}

async function fetchPaymentSourceByStudentId(client, orgId, studentIds) {
  const ids = Array.from(new Set((studentIds || []).map((id) => normalizeString(id)).filter(Boolean)));
  const result = new Map(ids.map((id) => [id, buildRegularPaymentSource()]));
  if (!ids.length) {
    return { data: result, error: null };
  }

  const today = todayKey();
  const { data: authorizations, error } = await selectInChunks(
    () => withOrgScope(client, 'hmo_authorizations', orgId)
      .select('id, student_id, provider_id, valid_from, expires_at, status')
      .eq('status', 'active'),
    'student_id',
    ids,
  );

  if (error) {
    if (error.code === '42P01') {
      return { data: result, error: null };
    }
    return { data: result, error };
  }

  const activeAuthorizations = (authorizations || [])
    .filter((row) => isDateInAuthorizationRange(row, today));
  if (!activeAuthorizations.length) {
    return { data: result, error: null };
  }

  const providerIds = Array.from(new Set(activeAuthorizations.map((row) => normalizeString(row?.provider_id)).filter(Boolean)));
  const { data: providers, error: providersError } = await selectInChunks(
    () => withOrgScope(client, 'hmo_providers', orgId).select('id, name'),
    'id',
    providerIds,
  );

  if (providersError && providersError.code !== '42P01') {
    return { data: result, error: providersError };
  }

  const providerNameById = new Map((providers || []).map((row) => [row.id, normalizeString(row?.name)]));
  const groupedByStudent = new Map();
  for (const authorization of activeAuthorizations) {
    const studentId = normalizeString(authorization?.student_id);
    if (!studentId) continue;
    if (!groupedByStudent.has(studentId)) {
      groupedByStudent.set(studentId, []);
    }
    groupedByStudent.get(studentId).push(authorization);
  }

  for (const [studentId, rows] of groupedByStudent.entries()) {
    const providerNames = Array.from(new Set(
      rows
        .map((row) => providerNameById.get(row.provider_id) || '')
        .filter(Boolean),
    ));
    const providerName = providerNames.length === 1
      ? providerNames[0]
      : providerNames.length > 1
        ? `${providerNames[0]} +${providerNames.length - 1}`
        : 'גורם מממן';

    result.set(studentId, {
      type: 'hmo',
      label: providerName,
      provider_name: providerName,
      active_authorization_count: rows.length,
    });
  }

  return { data: result, error: null };
}

async function attachPaymentSources(client, orgId, students) {
  const rows = Array.isArray(students) ? students : [];
  if (!rows.length) return rows;

  const { data: paymentSourceByStudentId, error } = await fetchPaymentSourceByStudentId(
    client,
    orgId,
    rows.map((student) => student?.id).filter(Boolean),
  );
  if (error) {
    throw error;
  }

  return rows.map((student) => ({
    ...student,
    finance_payment_source: paymentSourceByStudentId.get(student.id) || buildRegularPaymentSource(),
  }));
}

async function fetchClientProfilesByIds(client, orgId, clientProfileIds) {
  const ids = Array.from(new Set((clientProfileIds || []).filter(Boolean)));
  if (!ids.length) {
    return { data: new Map(), error: null };
  }

  const { data, error } = await selectInChunks(
    () => withOrgScope(client, 'client_profiles', orgId).select('*'),
    'id',
    ids,
  );

  if (error) {
    return { data: new Map(), error };
  }

  // is_active and special_rate are the status and the personal price today
  // (client_settings_history), not columns.
  let rows;
  try {
    rows = await withStatusToday(client, orgId, data || []);
    rows = await withClientPriceToday(client, orgId, rows, { profileKey: 'id' });
  } catch (statusError) {
    return { data: new Map(), error: statusError };
  }
  return {
    data: new Map(rows.map((row) => [row.id, row])),
    error: null,
  };
}

function partitionStudentAndProfileUpdates(updates = {}) {
  const studentUpdates = {};
  const clientProfileUpdates = {};

  Object.entries(updates || {}).forEach(([key, value]) => {
    if (CLIENT_PROFILE_FIELD_NAMES.has(key)) {
      clientProfileUpdates[key] = value;
    } else {
      studentUpdates[key] = value;
    }
  });

  return { studentUpdates, clientProfileUpdates };
}

function extractStudentId(context, req, body) {
  const candidate =
    normalizeNullableId(context?.bindingData?.studentId) ||
    normalizeNullableId(body?.student_id) ||
    normalizeNullableId(body?.studentId);

  if (candidate && UUID_PATTERN.test(candidate)) {
    return candidate;
  }
  return '';
}

async function findStudentByIdentityNumber(client, orgId, identityNumber) {
  const { data: foundProfile, error } = await findClientProfileByIdentityNumber(client, identityNumber, { orgId });
  if (error || !foundProfile?.id) {
    return { data: null, error };
  }
  const [clientProfile] = await withStatusToday(client, orgId, [foundProfile]);

  const { data: student, error: studentError } = await withOrgScope(client, 'students', orgId)
    .select('id, client_profile_id')
    .eq('client_profile_id', clientProfile.id)
    .limit(1)
    .maybeSingle();
  if (studentError) {
    return { data: null, error: studentError };
  }

  return {
    data: student
      ? mergeStudentWithClientProfile(student, clientProfile)
      : {
          id: null,
          client_profile_id: clientProfile.id,
          first_name: clientProfile.first_name,
          last_name: clientProfile.last_name,
          identity_number: clientProfile.identity_number,
          is_active: clientProfile.is_active !== false,
          client_profile: clientProfile,
        },
    error: null,
  };
}

/** One student as the API returns it: with the profile, today's status and price, and the guardian. */
async function loadStudentForResponse(client, orgId, studentId) {
  const { data: student, error } = await withOrgScope(client, 'students', orgId)
    .select('*')
    .eq('id', studentId)
    .maybeSingle();
  if (error || !student) return { student: null, error: error || null };

  const { data: profiles, error: profileError } = await fetchClientProfilesByIds(client, orgId, [student.client_profile_id]);
  if (profileError) return { student: null, error: profileError };
  const { guardian, error: guardianError } = await fetchPrimaryGuardianForClientProfile(client, orgId, student.client_profile_id);
  if (guardianError) return { student: null, error: guardianError };

  return {
    student: mergeStudentWithClientProfile(student, profiles.get(student.client_profile_id) || null, guardian),
    error: null,
  };
}

/** 409 with the client who already has the identity number, so the form can name them. */
async function respondDuplicateIdentity(context, client, orgId, identityNumber) {
  const { data: student, error } = await findStudentByIdentityNumber(client, orgId, identityNumber);
  if (error) {
    return respondStudentsListError(context, 500, 'failed_to_validate_identity_number', error, {
      action: 'load_client_with_same_identity_number',
    });
  }
  return respond(context, 409, { message: 'duplicate_identity_number', student });
}

function parseTimeToMinutes(value) {
  if (!value) {
    return Number.POSITIVE_INFINITY;
  }

  const parts = String(value).split(':');
  if (parts.length < 2) {
    return Number.POSITIVE_INFINITY;
  }

  const hours = Number.parseInt(parts[0], 10);
  const minutes = Number.parseInt(parts[1], 10);

  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    return Number.POSITIVE_INFINITY;
  }

  return (hours * 60) + minutes;
}

function compareTemplateSchedule(left, right) {
  const dayDiff = daySortValue(left?.day_of_week) - daySortValue(right?.day_of_week);
  if (dayDiff !== 0) {
    return dayDiff;
  }

  return parseTimeToMinutes(left?.time_of_day) - parseTimeToMinutes(right?.time_of_day);
}

function mergeStudentSchedules(students, scheduleMap) {
  return (students || []).map((student) => {
    const derivedSchedule = scheduleMap.get(student.id);

    if (!derivedSchedule) {
      return {
        ...student,
        default_day_of_week: normalizeDayToken(student.default_day_of_week),
        instructor_employee_id: normalizeString(student?.instructor_employee_id) || null,
        service_id: normalizeString(student?.service_id) || null,
        active_template_count: 0,
        has_multiple_templates: false,
        additional_templates: [],
      };
    }

    const allTemplates = Array.isArray(derivedSchedule.templates)
      ? [...derivedSchedule.templates].sort(compareTemplateSchedule)
      : [];
    const primaryTemplateKey = `${derivedSchedule.default_day_of_week || ''}|${derivedSchedule.default_session_time || ''}`;
    let skippedPrimary = false;
    const additionalTemplates = allTemplates.filter((template) => {
      const key = `${template?.day_of_week || ''}|${template?.time_of_day || ''}`;
      if (!skippedPrimary && key === primaryTemplateKey) {
        skippedPrimary = true;
        return false;
      }
      return true;
    });

    return {
      ...student,
      // lesson_templates is the source of truth for schedule in Reinex.
      default_day_of_week: derivedSchedule.default_day_of_week,
      default_session_time: derivedSchedule.default_session_time,
      instructor_employee_id: derivedSchedule.instructor_employee_id || null,
      service_id: derivedSchedule.service_id || null,
      active_template_count: derivedSchedule.active_template_count || 1,
      has_multiple_templates: Boolean(derivedSchedule.has_multiple_templates),
      additional_templates: additionalTemplates,
    };
  });
}

// Removed splitFullName - users now provide first_name, middle_name, last_name directly

function areTagIds(tags) {
  return (tags || []).every((tag) => UUID_PATTERN.test(tag));
}

function buildStudentPayload(body) {
  const firstName = normalizeString(body?.first_name ?? body?.firstName);
  const middleName = normalizeString(body?.middle_name ?? body?.middleName);
  const lastName = normalizeString(body?.last_name ?? body?.lastName);

  if (!firstName) {
    return { error: 'missing_first_name' };
  }
  if (!lastName) {
    return { error: 'missing_last_name' };
  }

  // Guardian ID (Optional) - Note: Using many-to-many relationship via student_guardians table
  const guardianId = body?.guardian_id ?? body?.guardianId ?? null;
  const guardianRelationshipRaw = body?.guardian_relationship ?? body?.guardianRelationship ?? null;
  if (guardianId && typeof guardianId !== 'string') {
    return { error: 'invalid_guardian_id' };
  }
  if (guardianId && !UUID_PATTERN.test(guardianId)) {
    return { error: 'invalid_guardian_id' };
  }

  let guardianRelationship = null;
  if (guardianId) {
    if (typeof guardianRelationshipRaw !== 'string') {
      return { error: 'guardian_relationship_required' };
    }
    const trimmed = guardianRelationshipRaw.trim();
    const allowedRelationships = new Set(['father', 'mother', 'self', 'caretaker', 'other']);
    if (!allowedRelationships.has(trimmed)) {
      return { error: 'invalid_guardian_relationship' };
    }
    guardianRelationship = trimmed;
  }

  // Phone validation: required if no guardian
  const phoneResult = validateIsraeliPhone(body?.phone);
  if (!guardianId && !phoneResult.value) {
    return { error: 'phone_required_without_guardian' };
  }
  if (!phoneResult.valid) {
    return { error: 'invalid_phone' };
  }

  const emailResult = coerceEmail(body?.email);
  if (!emailResult.valid) {
    return { error: 'invalid_email' };
  }

  const identityCandidate = body?.identity_number ?? body?.identityNumber ?? body?.national_id ?? body?.nationalId;
  const identityNumberResult = coerceIdentityNumber(identityCandidate);
  if (!identityNumberResult.valid) {
    return { error: 'invalid_identity_number' };
  }
  if (!identityNumberResult.value) {
    return { error: 'missing_identity_number' };
  }

  // New Reinex fields
  const dateOfBirthResult = coerceBirthDate(body?.date_of_birth ?? body?.dateOfBirth);
  if (!dateOfBirthResult.valid) {
    return { error: 'invalid_date_of_birth' };
  }

  const safetyNoteResult = coerceSafetyNote(body?.safety_note ?? body?.safetyNote);
  if (!safetyNoteResult.valid) {
    return { error: 'invalid_safety_note' };
  }

  const notificationMethodResult = coerceNotificationMethod(body?.default_notification_method ?? body?.notificationMethod);
  if (!notificationMethodResult.valid) {
    return { error: 'invalid_notification_method' };
  }

  const specialRateResult = coerceOptionalNumeric(body?.special_rate ?? body?.specialRate);
  if (!specialRateResult.valid) {
    return { error: 'invalid_special_rate' };
  }

  const medicalFlagsResult = coerceOptionalJsonb(body?.medical_flags ?? body?.medicalFlags);
  if (!medicalFlagsResult.valid) {
    return { error: 'invalid_medical_flags' };
  }

  const onboardingStatusResult = coerceOnboardingStatus(body?.onboarding_status ?? body?.onboardingStatus);
  if (!onboardingStatusResult.valid) {
    return { error: 'invalid_onboarding_status' };
  }

  const notesInternalResult = coerceOptionalText(body?.notes_internal ?? body?.notesInternal);
  if (!notesInternalResult.valid) {
    return { error: 'invalid_notes_internal' };
  }

  const medicalProviderResult = coerceOptionalText(body?.medical_provider ?? body?.medicalProvider);
  if (!medicalProviderResult.valid) {
    return { error: 'invalid_medical_provider' };
  }

  const tagsResult = coerceTags(body?.tags);
  if (!tagsResult.valid || !areTagIds(tagsResult.value)) {
    return { error: 'invalid_tags' };
  }

  const isActiveResult = coerceBooleanFlag(body?.is_active ?? body?.isActive, { defaultValue: true });
  if (!isActiveResult.valid) {
    return { error: 'invalid_is_active' };
  }
  const isActiveValue = isActiveResult.provided ? Boolean(isActiveResult.value) : true;

  return {
    payload: {
      first_name: firstName,
      middle_name: middleName || null,
      last_name: lastName,
      identity_number: identityNumberResult.value,
      date_of_birth: dateOfBirthResult.value,
      safety_note: safetyNoteResult.value,
      phone: phoneResult.value,
      email: emailResult.value,
      medical_provider: medicalProviderResult.value,
      default_notification_method: notificationMethodResult.value,
      special_rate: specialRateResult.value,
      medical_flags: medicalFlagsResult.value,
      tags: tagsResult.value,
      onboarding_status: onboardingStatusResult.value,
      notes_internal: notesInternalResult.value,
      is_active: isActiveValue,
    },
    guardianId: guardianId, // Return separately for student_guardians insertion
    guardianRelationship: guardianRelationship,
  };
}

function buildStudentUpdates(body) {
  const updates = {};
  let hasAny = false;
  let intakeNotes;

  if (Object.prototype.hasOwnProperty.call(body, 'first_name') || Object.prototype.hasOwnProperty.call(body, 'firstName')) {
    const firstName = normalizeString(body.first_name ?? body.firstName);
    if (!firstName) {
      return { error: 'invalid_first_name' };
    }
    updates['first_name'] = firstName;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'middle_name') || Object.prototype.hasOwnProperty.call(body, 'middleName')) {
    const middleName = normalizeString(body.middle_name ?? body.middleName);
    updates['middle_name'] = middleName || null;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'last_name') || Object.prototype.hasOwnProperty.call(body, 'lastName')) {
    const lastName = normalizeString(body.last_name ?? body.lastName);
    if (!lastName) {
      return { error: 'invalid_last_name' };
    }
    updates['last_name'] = lastName;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'phone')) {
    const { value, valid } = validateIsraeliPhone(body.phone);
    if (!valid) {
      return { error: 'invalid_phone' };
    }
    updates.phone = value;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'email')) {
    const { value, valid } = coerceEmail(body.email);
    if (!valid) {
      return { error: 'invalid_email' };
    }
    updates.email = value;
    hasAny = true;
  }

  // Date of birth
  if (Object.prototype.hasOwnProperty.call(body, 'date_of_birth') || Object.prototype.hasOwnProperty.call(body, 'dateOfBirth')) {
    const { value, valid } = coerceBirthDate(
      Object.prototype.hasOwnProperty.call(body, 'date_of_birth') ? body.date_of_birth : body.dateOfBirth
    );
    if (!valid) {
      return { error: 'invalid_date_of_birth' };
    }
    updates.date_of_birth = value;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'safety_note') || Object.prototype.hasOwnProperty.call(body, 'safetyNote')) {
    const { value, valid } = coerceSafetyNote(body.safety_note ?? body.safetyNote);
    if (!valid) {
      return { error: 'invalid_safety_note' };
    }
    updates.safety_note = value;
    hasAny = true;
  }

  // Notification method
  if (Object.prototype.hasOwnProperty.call(body, 'default_notification_method') || Object.prototype.hasOwnProperty.call(body, 'notificationMethod')) {
    const { value, valid } = coerceNotificationMethod(
      Object.prototype.hasOwnProperty.call(body, 'default_notification_method') ? body.default_notification_method : body.notificationMethod
    );
    if (!valid) {
      return { error: 'invalid_notification_method' };
    }
    updates.default_notification_method = value;
    hasAny = true;
  }

  // Special rate
  if (Object.prototype.hasOwnProperty.call(body, 'special_rate') || Object.prototype.hasOwnProperty.call(body, 'specialRate')) {
    const { value, valid } = coerceOptionalNumeric(
      Object.prototype.hasOwnProperty.call(body, 'special_rate') ? body.special_rate : body.specialRate
    );
    if (!valid) {
      return { error: 'invalid_special_rate' };
    }
    updates.special_rate = value;
    hasAny = true;
  }

  // Medical flags
  if (Object.prototype.hasOwnProperty.call(body, 'medical_flags') || Object.prototype.hasOwnProperty.call(body, 'medicalFlags')) {
    const { value, valid } = coerceOptionalJsonb(
      Object.prototype.hasOwnProperty.call(body, 'medical_flags') ? body.medical_flags : body.medicalFlags
    );
    if (!valid) {
      return { error: 'invalid_medical_flags' };
    }
    updates.medical_flags = value;
    hasAny = true;
  }

  // Onboarding status
  if (Object.prototype.hasOwnProperty.call(body, 'onboarding_status') || Object.prototype.hasOwnProperty.call(body, 'onboardingStatus')) {
    const { value, valid } = coerceOnboardingStatus(
      Object.prototype.hasOwnProperty.call(body, 'onboarding_status') ? body.onboarding_status : body.onboardingStatus
    );
    if (!valid) {
      return { error: 'invalid_onboarding_status' };
    }
    updates.onboarding_status = value;
    hasAny = true;
  }

  // Internal notes (replaces old 'notes' field)
  if (Object.prototype.hasOwnProperty.call(body, 'notes_internal') || Object.prototype.hasOwnProperty.call(body, 'notesInternal')) {
    const { value, valid } = coerceOptionalText(
      Object.prototype.hasOwnProperty.call(body, 'notes_internal') ? body.notes_internal : body.notesInternal
    );
    if (!valid) {
      return { error: 'invalid_notes_internal' };
    }
    updates.notes_internal = value;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'medical_provider') || Object.prototype.hasOwnProperty.call(body, 'medicalProvider')) {
    const { value, valid } = coerceOptionalText(
      Object.prototype.hasOwnProperty.call(body, 'medical_provider') ? body.medical_provider : body.medicalProvider
    );
    if (!valid) {
      return { error: 'invalid_medical_provider' };
    }
    updates.medical_provider = value;
    hasAny = true;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
    const { value, valid } = coerceTags(body.tags);
    if (!valid || !areTagIds(value)) {
      return { error: 'invalid_tags' };
    }
    updates.tags = value;
    hasAny = true;
  }

  if (
    Object.prototype.hasOwnProperty.call(body, 'is_active') ||
    Object.prototype.hasOwnProperty.call(body, 'isActive')
  ) {
    const source = Object.prototype.hasOwnProperty.call(body, 'is_active') ? body.is_active : body.isActive;
    const { value, valid } = coerceBooleanFlag(source, { defaultValue: true, allowUndefined: false });
    if (!valid) {
      return { error: 'invalid_is_active' };
    }
    updates.is_active = Boolean(value);
    hasAny = true;
  }

  if (
    Object.prototype.hasOwnProperty.call(body, 'intake_notes') ||
    Object.prototype.hasOwnProperty.call(body, 'intakeNotes')
  ) {
    const { value, valid } = coerceOptionalText(
      Object.prototype.hasOwnProperty.call(body, 'intake_notes') ? body.intake_notes : body.intakeNotes,
    );
    if (!valid) {
      return { error: 'invalid_notes' };
    }
    intakeNotes = value;
    hasAny = true;
  }

  if (
    Object.prototype.hasOwnProperty.call(body, 'identity_number') ||
    Object.prototype.hasOwnProperty.call(body, 'identityNumber') ||
    Object.prototype.hasOwnProperty.call(body, 'national_id') ||
    Object.prototype.hasOwnProperty.call(body, 'nationalId')
  ) {
    const source =
      Object.prototype.hasOwnProperty.call(body, 'identity_number')
        ? body.identity_number
        : Object.prototype.hasOwnProperty.call(body, 'identityNumber')
          ? body.identityNumber
          : Object.prototype.hasOwnProperty.call(body, 'national_id')
            ? body.national_id
            : body.nationalId;

    const { value, valid } = coerceIdentityNumber(source);
    if (!valid) {
      return { error: 'invalid_identity_number' };
    }
    updates.identity_number = value;
    hasAny = true;
  }

  // Guardian fields (stored in student_guardians, not students)
  const guardianProvided =
    Object.prototype.hasOwnProperty.call(body, 'guardian_id') ||
    Object.prototype.hasOwnProperty.call(body, 'guardianId');
  let guardianId;
  let guardianRelationship;

  if (guardianProvided) {
    const rawId = body?.guardian_id ?? body?.guardianId;
    // Explicit null or empty string means "clear guardian"
    if (rawId === null || rawId === '' || rawId === undefined) {
      guardianId = null;
      guardianRelationship = null;
    } else {
      if (typeof rawId !== 'string' || !UUID_PATTERN.test(rawId)) {
        return { error: 'invalid_guardian_id' };
      }
      guardianId = rawId;

      const rawRel = body?.guardian_relationship ?? body?.guardianRelationship;
      if (!rawRel || typeof rawRel !== 'string') {
        return { error: 'guardian_relationship_required' };
      }
      const allowedRelationships = new Set(['father', 'mother', 'self', 'caretaker', 'other']);
      const trimmedRel = rawRel.trim();
      if (!allowedRelationships.has(trimmedRel)) {
        return { error: 'invalid_guardian_relationship' };
      }
      guardianRelationship = trimmedRel;
    }
    hasAny = true;
  }

  if (!hasAny) {
    return { error: 'missing_updates' };
  }

  return { updates, intakeNotes, guardianProvided, guardianId, guardianRelationship };
}

function determineStatusFilter(query, canViewInactive = true) {
  const status = normalizeString(query?.status);
  if (canViewInactive && status === 'inactive') {
    return 'inactive';
  }
  if (canViewInactive && status === 'all') {
    return 'all';
  }
  if (canViewInactive) {
    const includeInactive = query?.include_inactive ?? query?.includeInactive;
    const includeFlag = coerceBooleanFlag(includeInactive, { defaultValue: false, allowUndefined: true });
    if (includeFlag.valid && includeFlag.value) {
      return 'all';
    }
  }
  return 'active';
}

function parsePagination(query) {
  const rawLimit = Number.parseInt(normalizeString(query?.limit) || '', 10);
  const rawOffset = Number.parseInt(normalizeString(query?.offset) || '', 10);

  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 25;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  return { limit, offset };
}

function parseDayFilter(query) {
  const rawDay = normalizeString(
    query?.day ?? query?.day_of_week ?? query?.default_day_of_week,
  );

  if (!rawDay) {
    return null;
  }

  const parsedDay = normalizeDayToken(rawDay);
  if (!parsedDay) {
    return Number.NaN;
  }

  return parsedDay;
}

function parseSortOrder(query) {
  const raw = normalizeString(query?.sort ?? query?.sort_by);
  if (raw === 'name') return 'name';
  return 'schedule'; // default: day → time → name
}

function isPaginationRequested(query) {
  const parsed = coerceBooleanFlag(query?.pagination ?? query?.paginated, {
    defaultValue: false,
    allowUndefined: true,
  });

  return Boolean(parsed.valid && parsed.value);
}

export default async function handler(context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST,PUT,PATCH' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);

  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    context.log?.error?.('students-list missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    context.log?.warn?.('students-list missing bearer token');
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authClient = createSupabaseAdminClient(adminConfig);

  let authResult;
  try {
    authResult = await authClient.auth.getUser(authorization.token);
  } catch (error) {
    context.log?.error?.('students-list failed to validate token', { message: error?.message });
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

  attachErrorTracking(context, req, supabase, {
    orgId,
    userId,
    metadata: { endpoint: 'students-list' },
  });

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('students-list failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondStudentsListError(context, 500, 'failed_to_verify_membership', membershipError, {
      action: 'verify_membership',
    });
  }

  const singleStudentId = normalizeString(context?.bindingData?.studentId);
  const opensOneStudent = method === 'GET' && UUID_PATTERN.test(singleStudentId);
  const logRefusedView = () => logRecordAccess(supabase, {
    orgId, userId, resourceType: 'student', resourceId: singleStudentId, action: 'viewed', refusedReason: 'forbidden',
  });

  if (!role) {
    if (opensOneStudent) await logRefusedView();
    return respond(context, 403, { message: 'forbidden' });
  }

  const canManageRoster = isAdminOrOffice(role);

  // GET: Fetch students list with role-based filtering
  if (method === 'GET') {
    // ── Single-student GET with guardian join ──
    if (opensOneStudent) {
      // Non-admin instructors can only view their own students
      if (!canManageRoster) {
        const { studentIds: instructorStudentIds, error: accessError } =
          await fetchStudentIdsForSignedInInstructor(supabase, userId, { orgId });
        if (accessError) {
          context.log?.error?.('students-list failed to verify instructor student access', {
            message: accessError.message,
            studentId: singleStudentId,
            userId,
          });
          return respondStudentsListError(context, 500, 'failed_to_load_student', accessError, {
            action: 'verify_instructor_student_access',
            student_id: singleStudentId,
          });
        }
        if (!instructorStudentIds.includes(singleStudentId)) {
          await logRefusedView();
          return respond(context, 403, { message: 'forbidden' });
        }
      }

      const { student: singleStudent, error: singleError } = await loadStudentForResponse(supabase, orgId, singleStudentId);
      if (singleError) {
        context.log?.error?.('students-list failed to load a student', { message: singleError.message, studentId: singleStudentId });
        return respondStudentsListError(context, 500, 'failed_to_load_student', singleError, {
          action: 'load_single_student',
          student_id: singleStudentId,
        });
      }
      if (!singleStudent) {
        return respond(context, 404, { message: 'student_not_found' });
      }

      await logRecordAccess(supabase, { orgId, userId, resourceType: 'student', resourceId: singleStudentId, action: 'viewed' });
      return respond(context, 200, canManageRoster ? singleStudent : withoutStudentMoney(singleStudent));
    }

    // ── List GET: filtered, sorted and paged in Postgres (public.list_students_roster) ──
    const paginationRequested = isPaginationRequested(req?.query);
    const { limit, offset } = parsePagination(req?.query);
    const dayFilter = parseDayFilter(req?.query);
    const sortOrder = parseSortOrder(req?.query);
    const searchTerm = normalizeString(req?.query?.search);
    const studentSearch = parseStudentSearchQuery(searchTerm);
    const tagFilter = normalizeString(req?.query?.tag ?? req?.query?.tags);

    if (Number.isNaN(dayFilter)) {
      return respond(context, 400, { message: 'invalid_day_filter' });
    }

    const respondEmptyRoster = () => {
      if (!paginationRequested) {
        return respond(context, 200, []);
      }
      return respond(context, 200, {
        data: [],
        total: 0,
        page_size: limit,
        page: Math.floor(offset / limit) + 1,
        offset,
        has_more: false,
      });
    };

    let instructorsCanViewInactive = true; // Default for admins

    // Non-admin users need to check the setting
    if (!canManageRoster) {
      const { value, error: settingsError } = await readInstructorsCanViewInactiveStudents(supabase, orgId);
      if (settingsError) {
        context.log?.warn?.('students-list failed to read inactive visibility setting', {
          message: settingsError?.message,
          orgId,
        });
      }
      instructorsCanViewInactive = value;
    }

    let instructorFilterId = '';
    let onlyStudentIds = null;

    // An instructor sees their own students only.
    if (!canManageRoster) {
      const { studentIds, error: scopeError } = await fetchStudentIdsForSignedInInstructor(supabase, userId, { orgId });
      if (scopeError) {
        context.log?.error?.('students-list failed to resolve the students of the signed-in instructor', { message: scopeError.message });
        return respondStudentsListError(context, 500, 'failed_to_load_students', scopeError, {
          action: 'resolve_signed_in_instructor',
        });
      }
      if (studentIds.length === 0) {
        return respondEmptyRoster();
      }
      onlyStudentIds = studentIds;
    } else {
      // Admins can optionally filter by instructor
      const assignedInstructorId = normalizeString(req?.query?.assigned_instructor_id);
      if (assignedInstructorId) {
        // Validate UUID format to prevent information disclosure
        if (!UUID_PATTERN.test(assignedInstructorId)) {
          return respond(context, 400, { message: 'invalid_instructor_id_format' });
        }
        instructorFilterId = assignedInstructorId;
      }
    }

    // Only the first tag filters, as before.
    const firstTag = tagFilter
      ? tagFilter.split(',').map((value) => normalizeString(value)).find(Boolean) || ''
      : '';
    if (firstTag && !UUID_PATTERN.test(firstTag)) {
      return respond(context, 400, { message: 'invalid_tag_filter' });
    }

    // A search made only of characters the search ignores (%, _ and commas) matches nobody.
    if (studentSearch.hasQuery && !studentSearch.primaryTerm) {
      return respondEmptyRoster();
    }

    const rosterParams = buildRosterRpcParams({
      orgId,
      status: determineStatusFilter(req?.query, instructorsCanViewInactive),
      tagId: firstTag || null,
      search: studentSearch,
      instructorEmployeeId: instructorFilterId || null,
      onlyStudentIds,
      day: dayFilter,
      sort: sortOrder,
      paginated: paginationRequested,
      limit,
      offset,
    });

    const { total, rows: rosterRows, error: rosterError } = await loadStudentsRoster(supabase, rosterParams);
    if (rosterError) {
      context.log?.error?.('students-list failed to load the roster', { message: rosterError.message });
      return respondStudentsListError(context, 500, 'failed_to_load_students', rosterError, {
        action: 'load_students_roster',
        pagination_requested: paginationRequested,
        instructor_filter: Boolean(instructorFilterId),
        search_present: studentSearch.hasQuery,
      });
    }

    if (!rosterRows.length) {
      if (!paginationRequested) {
        return respond(context, 200, []);
      }
      return respond(context, 200, {
        data: [],
        total,
        page_size: limit,
        page: Math.floor(offset / limit) + 1,
        offset,
        has_more: false,
      });
    }

    // Full rows for this page only, in roster order.
    const rosterStudentIds = rosterRows.map((row) => row.student_id);
    const { data: studentRows, error: studentsError } = await selectInChunks(
      () => withOrgScope(supabase, 'students', orgId).select('*'),
      'id',
      rosterStudentIds,
    );

    if (studentsError) {
      context.log?.error?.('students-list failed to fetch roster', { message: studentsError.message });
      return respondStudentsListError(context, 500, 'failed_to_load_students', studentsError, {
        action: 'load_roster_students',
        student_count: rosterStudentIds.length,
      });
    }

    const studentsById = new Map((studentRows || []).map((row) => [row.id, row]));
    let normalizedData = rosterStudentIds.map((id) => studentsById.get(id)).filter(Boolean);
    const rosterClientProfileIds = normalizedData.map((student) => student?.client_profile_id).filter(Boolean);

    const { data: clientProfilesById, error: profilesError } = await fetchClientProfilesByIds(
      supabase, orgId,
      rosterClientProfileIds,
    );

    if (profilesError) {
      context.log?.error?.('students-list failed to load client profiles for roster', { message: profilesError.message });
      return respondStudentsListError(context, 500, 'failed_to_load_students', profilesError, {
        action: 'load_roster_client_profiles',
        student_count: normalizedData.length,
      });
    }

    const { data: guardiansByClientProfileId, error: guardiansError } = await fetchPrimaryGuardiansByClientProfileIds(
      supabase, orgId,
      rosterClientProfileIds,
    );

    if (guardiansError) {
      context.log?.warn?.('students-list failed to load guardians for roster', { message: guardiansError.message });
    }

    normalizedData = normalizedData.map((student) => mergeStudentWithClientProfile(
      student,
      clientProfilesById.get(student.client_profile_id) || null,
      guardiansByClientProfileId.get(student.client_profile_id) || null,
    ));

    normalizedData = mergeStudentSchedules(normalizedData, buildScheduleMapFromRoster(rosterRows));

    const pageSize = limit;
    const page = Math.floor(offset / pageSize) + 1;
    const hasMore = offset + normalizedData.length < total;

    let responseRows = normalizedData;
    try {
      responseRows = canManageRoster
        ? await attachPaymentSources(supabase, orgId, responseRows)
        : responseRows.map(withoutStudentMoney);
    } catch (paymentSourceError) {
      context.log?.warn?.('students-list failed to load payment source tags', { message: paymentSourceError?.message });
      responseRows = responseRows.map((student) => ({
        ...student,
        finance_payment_source: buildRegularPaymentSource(),
      }));
    }

    if (!paginationRequested) {
      return respond(context, 200, responseRows);
    }

    return respond(context, 200, {
      data: responseRows,
      total,
      page_size: pageSize,
      page,
      offset,
      has_more: hasMore,
    });
  }

  // POST and PUT require admin or office role
  if (!canManageRoster) {
    return respond(context, 403, { message: 'forbidden' });
  }

  // POST: a new student. Everything the form holds is written in one transaction (create_student).
  if (method === 'POST') {
    const normalized = buildStudentPayload(body);
    if (normalized.error) {
      context.log?.warn?.('students-list validation failed', { errorCode: normalized.error });
      return respond(context, 400, { message: VALIDATION_MESSAGES[normalized.error] || normalized.error });
    }
    // The form sends one key while it is open: a repeated request returns the student it created.
    const requestId = normalizeString(body?.idempotency_key ?? body?.idempotencyKey) || null;
    if (requestId && !UUID_PATTERN.test(requestId)) {
      return respond(context, 400, { message: 'invalid_idempotency_key' });
    }

    const { is_active: isActive, special_rate: specialRate, ...columns } = normalized.payload;
    const { studentUpdates: student, clientProfileUpdates: profile } = partitionStudentAndProfileUpdates(columns);
    const createdBy = { created_by: userId, created_at: new Date().toISOString(), created_role: role };
    const { data: result, error } = await supabase.rpc('create_student', {
      p_org_id: orgId,
      p_actor_user_id: userId,
      p_request_id: requestId,
      p_student: {
        profile: { ...profile, metadata: { ...createdBy, source: 'students_list' } },
        student: { ...student, metadata: createdBy },
        is_active: isActive,
        special_rate: specialRate ?? null,
        guardian: normalized.guardianId
          ? { id: normalized.guardianId, relationship: normalized.guardianRelationship }
          : null,
      },
    });

    if (error) {
      if (error.message === 'guardian_not_found') {
        return respond(context, 400, { message: 'guardian_not_found' });
      }
      if (error.message === 'duplicate_identity_number') {
        return respondDuplicateIdentity(context, supabase, orgId, normalized.payload.identity_number);
      }
      context.log?.error?.('students-list failed to create student', { message: error.message });
      return respondStudentsListError(context, 500, 'failed_to_create_student', error, { action: 'create_student' });
    }

    const { student: created, error: reloadError } = await loadStudentForResponse(supabase, orgId, result.student.id);
    if (reloadError) {
      return respondStudentsListError(context, 500, 'failed_to_load_student', reloadError, {
        action: 'load_created_student',
        student_id: result.student.id,
      });
    }
    if (!result.created) {
      return respond(context, 200, { ...created, already_created: true });
    }

    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email || '',
      userRole: role,
      actionType: AUDIT_ACTIONS.STUDENT_CREATED,
      actionCategory: AUDIT_CATEGORIES.STUDENTS,
      resourceType: 'student',
      resourceId: created.id,
      details: {
        client_profile_id: created.client_profile_id,
        guardian_id: normalized.guardianId || null,
      },
    });

    return respond(context, 201, created);
  }

  const studentId = extractStudentId(context, req, body);
  if (!studentId) {
    return respond(context, 400, { message: 'invalid_student_id' });
  }

  // PUT: only the fields in the body, in one transaction (update_student).
  if (method === 'PUT') {
    const normalizedUpdates = buildStudentUpdates(body);
    if (normalizedUpdates.error) {
      return respond(context, 400, { message: VALIDATION_MESSAGES[normalizedUpdates.error] || normalizedUpdates.error });
    }
    const expectedUpdatedAt = normalizeString(body?.expected_updated_at ?? body?.expectedUpdatedAt) || null;
    if (expectedUpdatedAt && Number.isNaN(Date.parse(expectedUpdatedAt))) {
      return respond(context, 400, { message: 'invalid_expected_updated_at' });
    }

    const { is_active: isActive, special_rate: specialRate, ...columns } = normalizedUpdates.updates;
    const { studentUpdates, clientProfileUpdates } = partitionStudentAndProfileUpdates(columns);
    const now = new Date().toISOString();
    const changes = {
      profile: clientProfileUpdates,
      student: studentUpdates,
      metadata: { updated_by: userId, updated_at: now, updated_role: role },
    };
    if (normalizedUpdates.intakeNotes !== undefined) {
      Object.assign(changes.metadata, {
        intake_notes: normalizedUpdates.intakeNotes,
        intake_notes_updated_at: now,
        intake_notes_updated_by: userId,
      });
    }
    if (isActive !== undefined) changes.is_active = isActive;
    if (specialRate !== undefined) {
      // The personal price is dated (client-price.js): from today when the form sends no date.
      const checked = validateClientPriceVersion({
        amount: specialRate,
        effectiveDate: normalizeString(body?.special_rate_effective_date ?? body?.specialRateEffectiveDate) || todayKey(),
      });
      if (checked.error) {
        return respond(context, 400, { message: checked.error });
      }
      changes.price = { amount: checked.value.amount, effective_date: checked.value.effectiveDate };
    }
    if (normalizedUpdates.guardianProvided) {
      changes.guardian = { id: normalizedUpdates.guardianId, relationship: normalizedUpdates.guardianRelationship };
    }

    const { data: result, error } = await supabase.rpc('update_student', {
      p_org_id: orgId,
      p_student_id: studentId,
      p_changes: changes,
      p_expected_updated_at: expectedUpdatedAt,
      p_actor_user_id: userId,
    });
    if (error) {
      if (error.message === 'student_not_found') {
        return respond(context, 404, { message: 'student_not_found' });
      }
      if (error.message === 'guardian_not_found') {
        return respond(context, 400, { message: 'guardian_not_found' });
      }
      if (error.message === 'duplicate_identity_number') {
        return respondDuplicateIdentity(context, supabase, orgId, columns.identity_number);
      }
      context.log?.error?.('students-list failed to update student', { message: error.message, studentId });
      return respondStudentsListError(context, 500, 'failed_to_update_student', error, {
        action: 'update_student',
        student_id: studentId,
        requested_fields: Object.keys(normalizedUpdates.updates),
      });
    }
    if (result.outcome === 'version_conflict') {
      return respond(context, 409, { message: 'version_conflict', updated_at: result.updated_at });
    }

    const { student: updated, error: reloadError } = await loadStudentForResponse(supabase, orgId, studentId);
    if (reloadError) {
      return respondStudentsListError(context, 500, 'failed_to_load_student', reloadError, {
        action: 'load_updated_student',
        student_id: studentId,
      });
    }

    if (result.changed_fields.length > 0) {
      await logAuditEvent(supabase, {
        orgId,
        userId,
        userEmail: authResult.data.user.email || '',
        userRole: role,
        actionType: AUDIT_ACTIONS.STUDENT_UPDATED,
        actionCategory: AUDIT_CATEGORIES.STUDENTS,
        resourceType: 'student',
        resourceId: studentId,
        details: {
          updated_fields: result.changed_fields,
          client_profile_id: updated.client_profile_id,
          ...(result.changed_fields.includes('guardian')
            ? { guardian_change: { before: result.guardian_before, after: changes.guardian } }
            : {}),
        },
      });
    }

    return respond(context, 200, { ...updated, status_change: result.status_change });
  }

  // PATCH: the status from a date (suspend, return)
  const { data: existingStudent, error: fetchError } = await withOrgScope(supabase, 'students', orgId)
    .select('id, client_profile_id')
    .eq('id', studentId)
    .maybeSingle();

  if (fetchError) {
    context.log?.error?.('students-list failed to fetch student for PATCH', {
      message: fetchError.message,
      studentId,
    });
    return respondStudentsListError(context, 500, 'failed_to_fetch_student', fetchError, {
      action: 'fetch_student_for_status_update',
      student_id: studentId,
    });
  }

  if (!existingStudent) {
    return respond(context, 404, { message: 'student_not_found' });
  }

  const { data: profileRows, error: existingClientProfileError } = await fetchClientProfilesByIds(
    supabase, orgId, [existingStudent.client_profile_id],
  );
  const existingClientProfile = profileRows.get(existingStudent.client_profile_id) || null;

  if (existingClientProfileError || !existingClientProfile) {
    context.log?.error?.('students-list failed to fetch client profile for PATCH', {
      message: existingClientProfileError?.message,
      studentId,
      clientProfileId: existingStudent.client_profile_id,
    });
    return respondStudentsListError(context, 500, 'failed_to_fetch_student', existingClientProfileError || new Error('client profile missing for PATCH'), {
      action: 'fetch_client_profile_for_status_update',
      student_id: studentId,
      client_profile_id: existingStudent.client_profile_id,
    });
  }

  // The change: active or inactive from a date (today by default), and for a suspension an
  // optional return date. One RPC writes the versions and updates the lessons together.
  const isActiveSource = body?.is_active ?? body?.isActive;
  if (isActiveSource === null || isActiveSource === undefined) {
    return respond(context, 400, { message: 'missing_status_field' });
  }

  const { value: newIsActive, valid } = coerceBooleanFlag(isActiveSource, {
    defaultValue: true,
    allowUndefined: false,
  });

  if (!valid) {
    return respond(context, 400, { message: 'invalid_is_active' });
  }

  const effectiveDate = normalizeString(body?.effective_date ?? body?.effectiveDate) || todayKey();
  const returnDate = normalizeString(body?.return_date ?? body?.returnDate) || null;
  const oldIsActive = existingClientProfile.is_active !== false;
  const isLeaving = body?.leaving === true;
  if (isLeaving && (newIsActive || returnDate)) {
    return respond(context, 400, { message: 'invalid_leaving' });
  }

  // Nothing to do: the same status from today, with no return date and no change scheduled.
  if (!isLeaving && oldIsActive === newIsActive && effectiveDate === todayKey() && !returnDate && !existingClientProfile.status_next) {
    const { student: unchanged, error: loadError } = await loadStudentForResponse(supabase, orgId, studentId);
    if (loadError) {
      return respondStudentsListError(context, 500, 'failed_to_load_student', loadError, {
        action: 'load_student_without_status_change',
        student_id: studentId,
      });
    }
    return respond(context, 200, { ...unchanged, status_change: null });
  }

  let statusChange;
  try {
    const change = {
      orgId,
      clientProfileId: existingStudent.client_profile_id,
      effectiveDate,
      notes: normalizeString(body?.notes) || null,
      actorUserId: userId,
    };
    statusChange = isLeaving
      ? await leaveClientFromDate(supabase, change)
      : await setClientProfileStatus(supabase, { ...change, status: newIsActive ? 'active' : 'inactive', returnDate });
  } catch (statusError) {
    if (statusError?.code === 'invalid_status_change' || statusError?.code === '22023') {
      return respond(context, 400, { message: statusError.message });
    }
    return respondStudentsListError(context, 500, 'failed_to_update_student_status', statusError, {
      action: 'update_student_status',
      student_id: studentId,
      client_profile_id: existingStudent.client_profile_id,
      requested_is_active: newIsActive,
      effective_date: effectiveDate,
      return_date: returnDate,
    });
  }

  const { student: savedStudent, error: reloadError } = await loadStudentForResponse(supabase, orgId, studentId);
  if (reloadError) {
    return respondStudentsListError(context, 500, 'failed_to_load_student', reloadError, {
      action: 'load_student_after_status_update',
      student_id: studentId,
    });
  }
  const updated = { ...savedStudent, status_change: statusChange };

  // Audit: status changed
  await logAuditEvent(supabase, {
    orgId,
    userId,
    userEmail: authResult.data.user.email || '',
    userRole: role,
    actionType: AUDIT_ACTIONS.STUDENT_UPDATED,
    actionCategory: AUDIT_CATEGORIES.STUDENTS,
    resourceType: 'student',
    resourceId: studentId,
    details: {
      client_profile_id: existingStudent.client_profile_id,
      status_change: newIsActive ? 'reactivated' : isLeaving ? 'left' : 'suspended',
      status_before: oldIsActive,
      status_after: newIsActive,
      effective_date: effectiveDate,
      return_date: returnDate,
    },
  });

  return respond(context, 200, updated);
}
