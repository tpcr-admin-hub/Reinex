/* eslint-env node */
import { UUID_PATTERN, normalizeString, withOrgScope } from './org-bff.js';
import {
  coerceEmail,
  coerceIdentityNumber, identitySpellings,
  coerceNotificationMethod,
  coerceBirthDate,
  coerceTags,
  validateIsraeliPhone,
  coerceSafetyNote,
} from './student-validation.js';
import { setClientProfileStatus, takeStatusFromPayload } from './client-status.js';
import { todayKey } from './local-time.js';
import { selectInChunks } from './query-chunks.js';

function nowIso() {
  return new Date().toISOString();
}

function normalizeProfilePayload(payload = {}) {
  const rawOrgId = normalizeString(payload.org_id ?? payload.orgId);
  const orgId = rawOrgId && UUID_PATTERN.test(rawOrgId) ? rawOrgId : '';
  const firstName = normalizeString(payload.first_name ?? payload.firstName ?? payload.student_first_name ?? payload.studentFirstName);
  const middleName = normalizeString(payload.middle_name ?? payload.middleName);
  const lastName = normalizeString(payload.last_name ?? payload.lastName ?? payload.student_last_name ?? payload.studentLastName);
  const identityResult = coerceIdentityNumber(payload.identity_number ?? payload.identityNumber);
  const phoneResult = validateIsraeliPhone(payload.phone);
  const emailResult = coerceEmail(payload.email);
  const dateOfBirthResult = coerceBirthDate(payload.date_of_birth ?? payload.dateOfBirth);
  const safetyNoteResult = coerceSafetyNote(payload.safety_note ?? payload.safetyNote);
  const notificationMethodResult = coerceNotificationMethod(payload.default_notification_method ?? payload.defaultNotificationMethod ?? payload.delivery_method ?? payload.deliveryMethod);
  const tagsResult = coerceTags(payload.tags);
  const metadataResult = typeof payload.metadata === 'object' && payload.metadata !== null && !Array.isArray(payload.metadata)
    ? { value: payload.metadata, valid: true }
    : payload.metadata == null
      ? { value: null, valid: true }
      : { value: null, valid: false };
  const onboardingStatus = normalizeString(payload.onboarding_status ?? payload.onboardingStatus) || 'not_started';
  const isActive = typeof payload.is_active === 'boolean'
    ? payload.is_active
    : typeof payload.isActive === 'boolean'
      ? payload.isActive
      : true;

  return {
    valid: Boolean(
      firstName
      && lastName
      && identityResult.valid
      && phoneResult.valid
      && emailResult.valid
      && dateOfBirthResult.valid
      && safetyNoteResult.valid
      && notificationMethodResult.valid
      && tagsResult.valid
      && metadataResult.valid
      && (!rawOrgId || Boolean(orgId))
    ),
    payload: {
      org_id: orgId || null,
      first_name: firstName,
      middle_name: middleName || null,
      last_name: lastName,
      identity_number: identityResult.value,
      phone: phoneResult.value,
      email: emailResult.value,
      date_of_birth: dateOfBirthResult.value,
      safety_note: safetyNoteResult.value,
      default_notification_method: notificationMethodResult.value || 'whatsapp',
      tags: tagsResult.value,
      onboarding_status: onboardingStatus,
      is_active: isActive,
      metadata: metadataResult.value,
    },
  };
}

export async function findClientProfileByIdentityNumber(tenantClient, identityNumber, { excludeId, orgId } = {}) {
  const normalizedOrgId = normalizeString(orgId);
  const normalized = coerceIdentityNumber(identityNumber);
  if (!normalized.valid || !normalized.value) {
    return { data: null, error: null };
  }

  // The same person (same identity number) can be a client of several organisations, each with its
  // own profile: the lookup is always inside one organisation.
  if (!normalizedOrgId || !UUID_PATTERN.test(normalizedOrgId)) {
    return { data: null, error: new Error('findClientProfileByIdentityNumber needs the organisation id') };
  }

  let query = withOrgScope(tenantClient, 'client_profiles', normalizedOrgId)
    .select('*')
    .in('identity_number', identitySpellings(normalized.value))
    .order('id');

  if (excludeId) {
    query = query.neq('id', excludeId);
  }

  const { data, error } = await query;
  if (error) return { data: null, error };
  return { data: data.find((profile) => profile.identity_number === normalized.value) || data[0] || null, error: null };
}

export async function findClientProfileById(tenantClient, orgId, clientProfileId) {
  if (!UUID_PATTERN.test(String(clientProfileId || '')) || !normalizeString(orgId)) {
    return { data: null, error: null };
  }
  const { data, error } = await withOrgScope(tenantClient, 'client_profiles', orgId)
    .select('*')
    .eq('id', clientProfileId)
    .maybeSingle();
  return { data, error };
}

export async function createOrReuseClientProfile(tenantClient, payload = {}) {
  const normalized = normalizeProfilePayload(payload);
  if (!normalized.valid) {
    throw new Error('invalid_client_profile_payload');
  }

  const orgId = normalizeString(normalized.payload.org_id);

  const identityNumber = normalized.payload.identity_number;
  if (identityNumber) {
    const { data: existingProfile, error } = await findClientProfileByIdentityNumber(tenantClient, identityNumber, { orgId });
    if (error) throw new Error(`failed_to_lookup_client_profile:${error.message}`);

    if (existingProfile) {
      const safeUpdates = {};
      if (!normalizeString(existingProfile.phone) && normalized.payload.phone) safeUpdates.phone = normalized.payload.phone;
      if (!normalizeString(existingProfile.email) && normalized.payload.email) safeUpdates.email = normalized.payload.email;
      if (!Array.isArray(existingProfile.tags) && normalized.payload.tags) safeUpdates.tags = normalized.payload.tags;
      if (!normalizeString(existingProfile.onboarding_status) && normalized.payload.onboarding_status) {
        safeUpdates.onboarding_status = normalized.payload.onboarding_status;
      }
      if (Object.keys(safeUpdates).length) {
        safeUpdates.updated_at = nowIso();
        let updateQuery = tenantClient
          .from('client_profiles')
          .update(safeUpdates)
          .eq('id', existingProfile.id);
        if (orgId && UUID_PATTERN.test(orgId)) {
          updateQuery = updateQuery.eq('org_id', orgId);
        }
        const { data: updatedProfile, error: updateError } = await updateQuery.select('*').single();
        if (updateError || !updatedProfile?.id) {
          throw new Error(`failed_to_update_client_profile:${updateError?.message || 'unknown_error'}`);
        }
        return {
          clientProfileId: updatedProfile.id,
          action: 'updated_existing',
          beforeState: existingProfile,
          afterState: updatedProfile,
        };
      }

      return {
        clientProfileId: existingProfile.id,
        action: 'reused_existing',
        beforeState: existingProfile,
        afterState: existingProfile,
      };
    }
  }

  // The status is dated (client_settings_history), not a column: a profile created inactive gets
  // an "inactive" version from today.
  const { columns, isActive } = takeStatusFromPayload(normalized.payload);
  const { data, error } = await tenantClient
    .from('client_profiles')
    .insert({
      ...columns,
      org_id: orgId || undefined,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .select('*')
    .single();

  if (error || !data?.id) {
    throw new Error(`failed_to_create_client_profile:${error?.message || 'unknown_error'}`);
  }

  if (isActive === false) {
    await setClientProfileStatus(tenantClient, {
      orgId: data.org_id,
      clientProfileId: data.id,
      status: 'inactive',
      effectiveDate: todayKey(),
      actorUserId: payload.actor_user_id || payload.actorUserId || null,
    });
  }

  return {
    clientProfileId: data.id,
    action: 'created',
    beforeState: null,
    afterState: data,
  };
}

/**
 * The organisation's guardian with this phone (then this e-mail), or a new one.
 */
export async function createOrReuseGuardianByParts(tenantClient, { orgId, firstName, lastName, phone, email }) {
  if (!UUID_PATTERN.test(String(orgId || ''))) {
    throw new Error('invalid_org_id');
  }

  const normalizedPhone = validateIsraeliPhone(phone);
  const normalizedEmail = coerceEmail(email);

  // Look up by phone first, then fall back to email
  let existingId = null;

  if (normalizedPhone.valid && normalizedPhone.value) {
    const { data, error } = await withOrgScope(tenantClient, 'guardians', orgId)
      .select('id')
      .eq('phone', normalizedPhone.value)
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`failed_to_lookup_guardian:${error.message}`);
    if (data?.id) existingId = data.id;
  }

  if (!existingId && normalizedEmail.valid && normalizedEmail.value) {
    const { data, error } = await withOrgScope(tenantClient, 'guardians', orgId)
      .select('id')
      .eq('email', normalizedEmail.value)
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(`failed_to_lookup_guardian:${error.message}`);
    if (data?.id) existingId = data.id;
  }

  if (existingId) {
    return { guardianId: existingId, action: 'reused_existing' };
  }

  const { data, error } = await withOrgScope(tenantClient, 'guardians', orgId)
    .insert({
      first_name: firstName,
      last_name: lastName || null,
      phone: normalizedPhone.value || null,
      email: normalizedEmail.value || null,
    })
    .select('id')
    .single();

  if (error || !data?.id) {
    throw new Error(`failed_to_create_guardian:${error?.message || 'unknown_error'}`);
  }

  return { guardianId: data.id, action: 'created' };
}

export async function upsertClientGuardianLink(tenantClient, { orgId, clientProfileId, guardianId, relationship }) {
  if (!UUID_PATTERN.test(String(orgId || '')) || !UUID_PATTERN.test(String(clientProfileId || '')) || !UUID_PATTERN.test(String(guardianId || ''))) return;
  const { error } = await tenantClient
    .from('client_guardians')
    .upsert({
      org_id: orgId,
      client_profile_id: clientProfileId,
      guardian_id: guardianId,
      relationship,
      is_primary: true,
    }, { onConflict: 'org_id,client_profile_id,guardian_id' });

  if (error) throw new Error(`failed_to_link_guardian:${error.message}`);
}

/**
 * The primary guardian of each of the given client profiles: { data: Map(profile id -> guardian), error }.
 * The same order as set_client_primary_guardian: primary first, then the earliest link.
 */
export async function fetchPrimaryGuardiansByClientProfileIds(client, orgId, clientProfileIds) {
  const ids = Array.from(new Set((clientProfileIds || []).filter((id) => UUID_PATTERN.test(String(id || '')))));
  if (!ids.length || !normalizeString(orgId)) return { data: new Map(), error: null };

  const { data: links, error: linksError } = await selectInChunks(
    () => withOrgScope(client, 'client_guardians', orgId)
      .select('client_profile_id, guardian_id, relationship, is_primary')
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    'client_profile_id',
    ids,
  );
  if (linksError) return { data: new Map(), error: linksError };

  const linkByProfile = new Map();
  for (const link of links || []) {
    if (!linkByProfile.has(link.client_profile_id)) linkByProfile.set(link.client_profile_id, link);
  }
  const { data: guardians, error: guardiansError } = await selectInChunks(
    () => withOrgScope(client, 'guardians', orgId).select('id, first_name, middle_name, last_name, phone, email'),
    'id',
    Array.from(new Set(Array.from(linkByProfile.values()).map((link) => link.guardian_id))),
  );
  if (guardiansError) return { data: new Map(), error: guardiansError };

  const guardianById = new Map((guardians || []).map((row) => [row.id, row]));
  const result = new Map();
  for (const [clientProfileId, link] of linkByProfile) {
    const guardian = guardianById.get(link.guardian_id);
    if (!guardian) continue;
    result.set(clientProfileId, {
      id: guardian.id,
      first_name: guardian.first_name,
      middle_name: guardian.middle_name || null,
      last_name: guardian.last_name,
      phone: guardian.phone || null,
      email: guardian.email || null,
      relationship: link.relationship,
      is_primary: link.is_primary ?? true,
    });
  }
  return { data: result, error: null };
}

export async function fetchPrimaryGuardianForClientProfile(client, orgId, clientProfileId) {
  const { data, error } = await fetchPrimaryGuardiansByClientProfileIds(client, orgId, [clientProfileId]);
  return { guardian: data.get(clientProfileId) || null, error };
}

/**
 * The student of a client profile, created when there is none. The profile's earlier forms, codes,
 * waiting-list entries and lessons are linked to it in the same transaction, also when the student
 * already exists. Needs a client that names the actor (history-actor.js): lessons are recorded.
 */
export async function ensureStudentForClientProfile(client, orgId, clientProfileId) {
  if (!UUID_PATTERN.test(String(clientProfileId || ''))) {
    return { student: null, created: false, error: 'invalid_client_profile_id' };
  }
  const { data, error } = await client.rpc('ensure_student_for_client_profile', {
    p_org_id: orgId,
    p_client_profile_id: clientProfileId,
  });
  if (error?.message === 'client_profile_not_found') {
    return { student: null, created: false, error: 'client_profile_not_found' };
  }
  if (error) throw error;
  return { student: data.student, created: data.created, error: null };
}

export function buildClientProfileDisplayName(row) {
  return [row?.first_name, row?.middle_name, row?.last_name].filter(Boolean).join(' ').trim() || 'ללא שם';
}

// ── Privacy masking ───────────────────────────────────────────────────────────

// Frozen null-payload for anonymized client_profile rows.
// Allocated once at module load; spread-reused on every masked row call.
const ANONYMIZED_PROFILE_NULLS = Object.freeze({
  identity_number: null,
  phone: null,
  email: null,
  date_of_birth: null,
  safety_note: null,
  metadata: null,
});

/**
 * Mask sensitive fields for a client_profile row before it is returned to callers.
 *
 * Always strips the internal `pii_encrypted_data` bucket column.
 * Nulls encrypted fields (identity_number, phone, email, date_of_birth, safety_note, metadata)
 * when privacy_status === 'anonymized'.
 *
 * Optimised for tight roster loops:
 *  - When the row is not anonymized AND the bucket column is absent (explicit SELECT),
 *    the original object reference is returned with zero allocation.
 *  - The null-payload object is frozen and reused, never recreated per call.
 */
export function maskIfAnonymized(profileRow) {
  if (!profileRow) return profileRow;
  const hasBucket = Object.prototype.hasOwnProperty.call(profileRow, 'pii_encrypted_data');
  if (profileRow.privacy_status === 'anonymized') {
    const { pii_encrypted_data: _bucket, ...safe } = profileRow;
    return { ...safe, ...ANONYMIZED_PROFILE_NULLS };
  }
  if (hasBucket) {
    const { pii_encrypted_data: _bucket, ...safe } = profileRow;
    return safe;
  }
  return profileRow;
}
