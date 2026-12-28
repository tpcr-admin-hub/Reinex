/* eslint-env node */
/**
 * POST /api/system-admin-client-privacy { org_id, action, ... } (system admin only)
 *
 *   find          { query }                          clients by name, with their privacy state
 *   place_hold    { client_profile_id, reason }      blocks sealing the client and purging the org
 *   release_hold  { client_profile_id, reason }
 *   recover       { student_id, legal_basis, requested_by }  returns the sealed details: to the farm's owner,
 *                 with a signed request (docs/product/privacy-documents.md, form 2), or for a legal demand
 *
 * Recovery changes no row: the client stays sealed. A hold and a recovery are written to audit_log
 * before they happen, and stop when that write fails, so neither exists without its record.
 * POST only, so a client's name never reaches a URL. Sealing itself: api/system-admin-pseudonymize.
 */
import { respondTrackedError, respondWithTracking } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  UUID_PATTERN,
  ensureSystemAdmin,
  isValidOrgId,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  withOrgScope,
} from '../_shared/org-bff.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { logAuditEvent } from '../_shared/audit-log.js';
import { decryptStorageProfile } from '../_shared/storage-encryption.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { containsFilterValue } from '../_shared/filter-text.js';
import {
  PiiSealingError,
  hasPersonalIdentifiers,
  loadClientForSealing,
  openClientDetails,
  openClientRecords,
  readPiiKeys,
} from '../_shared/pii-sealing.js';

const FIND_LIMIT = 20;
const MIN_LEGAL_BASIS_LENGTH = 10;
const FILE_URL_TTL_SECONDS = 60 * 60;
const REQUESTERS = new Set(['farm_owner', 'legal_demand']);

/** One `or` filter per word of the search: every word is in one of the names. */
function nameFilters(query) {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => ['first_name', 'middle_name', 'last_name'].map((column) => `${column}.ilike.${containsFilterValue(term)}`).join(','));
}

function privacyState(student) {
  const sealed = [student.privacy_status, student.client_profile.privacy_status].filter((status) => status === 'anonymized');
  if (sealed.length === 0) return 'active';
  return sealed.length === 2 ? 'sealed' : 'partly_sealed';
}

export default async function systemAdminClientPrivacy(context, req) {
  if (String(req.method || '').toUpperCase() !== 'POST') {
    return respond(context, 405, { message: 'method_not_allowed' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }
  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer_token' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);
  let admin;
  try {
    admin = await ensureSystemAdmin(req, supabase, authorization, { context });
  } catch (error) {
    return respondWithTracking(context, req, supabase, error?.statusCode || 403, { message: error?.message || 'forbidden' }, { error });
  }

  const body = parseRequestBody(req);
  const orgId = normalizeString(body?.org_id);
  if (!isValidOrgId(orgId)) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  const fail = (message, error) => respondTrackedError(context, req, supabase, {
    status: 500, message, error, orgId, userId: admin.userId,
  });
  const audit = (actionType, resourceType, resourceId, details) => logAuditEvent(supabase, {
    orgId,
    userId: admin.userId,
    userEmail: admin.email,
    userRole: 'system_admin',
    actionType,
    actionCategory: 'admin_control',
    resourceType,
    resourceId,
    details,
  });

  const action = normalizeString(body?.action);
  if (action === 'find') return find();
  if (action === 'place_hold' || action === 'release_hold') return changeHold(action === 'place_hold');
  if (action === 'recover') return recover();
  return respond(context, 400, { message: 'invalid_action' });

  async function find() {
    const filters = nameFilters(normalizeString(body?.query));
    if (filters.length === 0) {
      return respond(context, 400, { message: 'query_required' });
    }
    let query = withOrgScope(supabase, 'students', orgId)
      .select('id, privacy_status, client_profile:client_profiles!inner(id, first_name, middle_name, last_name, privacy_status, legal_hold_at)');
    for (const filter of filters) query = query.or(filter, { referencedTable: 'client_profile' });
    const { data, error } = await query.order('id').limit(FIND_LIMIT);
    if (error) return fail('database_error', error);
    const clients = (data || []).map((student) => ({
      student_id: student.id,
      client_profile_id: student.client_profile.id,
      name: [student.client_profile.first_name, student.client_profile.middle_name, student.client_profile.last_name].filter(Boolean).join(' '),
      privacy_state: privacyState(student),
      legal_hold_at: student.client_profile.legal_hold_at,
    }));
    return respond(context, 200, { clients, limit: FIND_LIMIT });
  }

  /** A link for each sealed document, good for an hour. A file that has no link says why. */
  async function sealedFiles(records = []) {
    const { data: documents, error } = await selectInChunks(
      () => withOrgScope(supabase, 'Documents', orgId).select('id, path, storage_provider'), 'id', [...new Set(records.map((record) => record.id))],
    );
    if (error) throw error;
    if (documents.length === 0) return [];
    const { data: organization, error: organizationError } = await supabase
      .from('organizations').select('storage_profile').eq('id', orgId).single();
    if (organizationError) throw organizationError;
    const names = new Map(records.map((record) => [record.id, record.values.original_name || record.values.name]));
    return Promise.all(documents.map(async (document) => {
      const name = names.get(document.id);
      try {
        const driver = document.storage_provider === 'byos'
          ? getStorageDriver('byos', decryptStorageProfile(organization.storage_profile, env).byos, env)
          : getStorageDriver('managed', null, env);
        return { id: document.id, name, url: await driver.getDownloadUrl(document.path, FILE_URL_TTL_SECONDS, name, 'attachment') };
      } catch (fileError) {
        context.log?.warn?.('system-admin-client-privacy: no link for a sealed document', { documentId: document.id, message: fileError?.message });
        return { id: document.id, name, url: null, error: 'file_link_failed' };
      }
    }));
  }

  async function changeHold(place) {
    const clientProfileId = normalizeString(body?.client_profile_id);
    const reason = normalizeString(body?.reason);
    if (!UUID_PATTERN.test(clientProfileId)) return respond(context, 400, { message: 'invalid_client_profile_id' });
    if (!reason) return respond(context, 400, { message: 'reason_required' });
    if (hasPersonalIdentifiers(reason)) return respond(context, 400, { message: 'reason_has_personal_details' });

    const { data: profile, error } = await withOrgScope(supabase, 'client_profiles', orgId)
      .select('id, legal_hold_at')
      .eq('id', clientProfileId)
      .maybeSingle();
    if (error) return fail('database_error', error);
    if (!profile) return respond(context, 404, { message: 'client_not_found' });
    if (place && profile.legal_hold_at) return respond(context, 409, { message: 'legal_hold_active' });
    if (!place && !profile.legal_hold_at) return respond(context, 409, { message: 'no_legal_hold' });

    const auditId = await audit(
      place ? 'client.legal_hold_placed' : 'client.legal_hold_released', 'client_profile', clientProfileId, { reason },
    );
    if (!auditId) return fail('audit_log_write_failed', new Error('legal hold not changed: audit_log write failed'));

    const { data: updated, error: updateError } = await withOrgScope(supabase, 'client_profiles', orgId)
      .update({ legal_hold_at: place ? new Date().toISOString() : null })
      .eq('id', clientProfileId)
      .select('id, legal_hold_at')
      .single();
    if (updateError) return fail('legal_hold_update_failed', updateError);
    return respond(context, 200, { client_profile_id: updated.id, legal_hold_at: updated.legal_hold_at });
  }

  async function recover() {
    const studentId = normalizeString(body?.student_id);
    const legalBasis = normalizeString(body?.legal_basis);
    if (!UUID_PATTERN.test(studentId)) return respond(context, 400, { message: 'invalid_student_id' });
    if (!REQUESTERS.has(body?.requested_by)) return respond(context, 400, { message: 'requested_by_required' });
    if (legalBasis.length < MIN_LEGAL_BASIS_LENGTH) return respond(context, 400, { message: 'legal_basis_required' });
    if (hasPersonalIdentifiers(legalBasis)) return respond(context, 400, { message: 'reason_has_personal_details' });

    let client;
    try {
      client = await loadClientForSealing(supabase, orgId, studentId);
    } catch (error) {
      return fail('database_error', error);
    }
    if (!client?.profile) return respond(context, 404, { message: 'student_not_found' });
    const sealedRows = [client.student, client.profile, ...client.guardians].filter((row) => row.pii_encrypted_data);
    if (sealedRows.length === 0) return respond(context, 409, { message: 'client_not_sealed' });

    let details;
    try {
      const keys = readPiiKeys(env);
      details = { ...openClientDetails(keys, client), records: await openClientRecords(supabase, orgId, keys, client.profile.id) };
      details.files = await sealedFiles(details.records.Documents);
    } catch (error) {
      if (!(error instanceof PiiSealingError)) return fail('recovery_failed', error);
      return respondTrackedError(context, req, supabase, {
        status: 500, message: error.code, error, orgId, userId: admin.userId, metadata: { key_id: error.keyId },
      });
    }

    const auditId = await audit('client.sealed_details_recovered', 'student', studentId, {
      client_profile_id: client.profile.id,
      guardian_ids: client.guardians.map((guardian) => guardian.id),
      legal_basis: legalBasis,
      requested_by: body.requested_by,
    });
    if (!auditId) return fail('audit_log_write_failed', new Error('sealed details not returned: audit_log write failed'));

    return respond(context, 200, { student_id: studentId, details }, { 'Cache-Control': 'no-store' });
  }
}
