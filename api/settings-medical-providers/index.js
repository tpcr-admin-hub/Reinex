/* eslint-env node */
import { respondWithTracking, respondTrackedError } from '../_shared/error-events.js';
import { randomUUID } from 'node:crypto';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminOrOffice,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import { withUserMessage } from '../_shared/user-message.js';
import { HMO_PAYMENT_MODES, HMO_POST_COVERAGE_POLICIES, loadHmoAuthorizations, loadHmoProviders, loadHmoTrackMap } from '../_shared/hmo.js';
import {
  TRACK_PRICE_SINCE_THE_BEGINNING,
  authorizationsWithOwnAmounts,
  isSameAsTrackPriceOnDate,
  saveTrackPriceVersion,
  validateTrackPriceVersion,
} from '../_shared/hmo-track-prices.js';
import { todayKey } from '../_shared/local-time.js';
import { rowExistsInOrg } from '../_shared/org-row.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { logMoneyAudit } from '../_shared/money-audit.js';

const MAX_BODY_BYTES = 48 * 1024;

function normalizeTrackPayload(body = {}) {
  const paymentMode = normalizeString(body?.payment_mode).toLowerCase();
  const postCoveragePolicy = normalizeString(body?.default_post_coverage_policy).toLowerCase();
  return {
    provider_id: normalizeString(body?.provider_id),
    service_id: normalizeString(body?.service_id),
    name: normalizeString(body?.name),
    payment_mode: HMO_PAYMENT_MODES.has(paymentMode) ? paymentMode : '',
    default_post_coverage_policy: HMO_POST_COVERAGE_POLICIES.has(postCoveragePolicy) ? postCoveragePolicy : '',
    default_workflow_notes: normalizeString(body?.default_workflow_notes) || '',
    is_active: body?.is_active !== false,
    metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
  };
}

const TRACK_COLUMNS = 'id, provider_id, service_id, name, payment_mode, default_post_coverage_policy, default_workflow_notes, is_active, metadata, created_at, updated_at';

/**
 * The amounts of a track save, as a dated version (hmo_track_price_history): a new track from the
 * beginning, an edit from `price_effective_date` (today when not given). Returns { value } (null when
 * the body has no amounts) or { error }.
 */
function readTrackPriceVersion(body, track, { isNew }) {
  const hasAmounts = ['default_customer_charge_amount', 'default_insurer_claim_amount', 'default_post_coverage_customer_charge_amount']
    .some((key) => Object.prototype.hasOwnProperty.call(body || {}, key));
  if (!hasAmounts) return isNew ? { error: 'invalid_default_customer_charge_amount' } : { value: null };
  const checked = validateTrackPriceVersion({
    customerChargeAmount: body?.default_customer_charge_amount,
    insurerClaimAmount: body?.default_insurer_claim_amount,
    postCoverageCustomerChargeAmount: track.default_post_coverage_policy === 'explicit_customer_charge'
      ? body?.default_post_coverage_customer_charge_amount
      : null,
    effectiveDate: isNew ? TRACK_PRICE_SINCE_THE_BEGINNING : (body?.price_effective_date || todayKey()),
  });
  if (checked.error) return checked;
  if (track.is_active && checked.value.insurerClaimAmount === 0) return { error: 'fund_pays_nothing' };
  if (track.default_post_coverage_policy === 'explicit_customer_charge' && checked.value.postCoverageCustomerChargeAmount == null) {
    return { error: 'missing_default_post_coverage_customer_charge_amount' };
  }
  return checked;
}

/**
 * A track in use is one its fund pays for (owner decision 2026-12-31): not a payment mode in which the
 * client pays everything, and not a claim of zero (readTrackPriceVersion). Such a track can be disabled.
 */
function isTrackOfNoFund(track) {
  return track.is_active && track.payment_mode === 'fully_paid_by_customer';
}

const FUND_PAYS_NOTHING = withUserMessage({
  code: 'fund_pays_nothing',
  message: 'מסלול שהקופה לא משלמת עליו אינו מסלול של קופה. יש להזין את הסכום שהקופה משלמת, או לגבות מהלקוח מחיר רגיל בלי מסלול.',
});

function trackPriceRefusal(error) {
  return error === 'fund_pays_nothing' ? FUND_PAYS_NOTHING : { message: error };
}

/** The code of a fund or a service that is not in the org; null when both are. */
async function findMissingTrackReference(client, orgId, track) {
  if (!await rowExistsInOrg(client, 'hmo_providers', orgId, track.provider_id)) return 'provider_not_found';
  if (!await rowExistsInOrg(client, 'Services', orgId, track.service_id)) return 'service_not_found';
  return null;
}

async function respondWithProviders(context, client, orgId, { namesOnly = false } = {}) {
  const loaded = await loadHmoProviders(client, { orgId });
  // The tracks of a fund hold what it and the family pay.
  const providers = namesOnly ? loaded.map(({ id, name }) => ({ id, name })) : loaded;
  return respond(context, 200, { providers }, { 'Cache-Control': 'no-store' });
}

export default async function (context, req) {
  context.log?.info?.('settings-medical-providers: request received', { method: req.method });

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);
  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (authError) {
    context.log?.error?.('settings-medical-providers failed to validate token', { message: authError?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
    return respond(context, 405, { message: 'method_not_allowed' }, { Allow: 'GET,POST,PUT,DELETE' });
  }

  const body = method === 'GET'
    ? {}
    : parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'settings-medical-providers' });
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, authResult.data.user.id);
  } catch (membershipError) {
    context.log?.error?.('settings-medical-providers: failed to verify membership', { message: membershipError?.message });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId });
  }

  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'GET') {
    try {
      return await respondWithProviders(context, supabase, orgId, { namesOnly: !isAdminOrOffice(role) });
    } catch (error) {
      context.log?.error?.('settings-medical-providers: failed to load providers', { message: error?.message, code: error?.code });
      return respondWithTracking(context, req, supabase, 500, { message: error?.code === '42P01' ? 'schema_upgrade_required' : 'failed_to_load_providers' }, { error, orgId });
    }
  }

  if (!isAdminOrOffice(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const entity = normalizeString(body?.entity).toLowerCase() || 'provider';

  try {
    // Who changed a fund or a track, under the fund (90, "The audit log").
    const audit = (eventType, providerId, details) => logMoneyAudit(supabase, {
      orgId, userId: authResult.data.user.id, eventType, resourceType: 'hmo_provider', resourceId: providerId, details,
    });

    if (method === 'POST' && entity === 'provider') {
      const name = normalizeString(body?.name);
      if (!name) {
        return respond(context, 400, { message: 'missing_provider_name' });
      }
      if (name.length > 120) {
        return respond(context, 400, { message: 'provider_name_too_long' });
      }

      const payload = {
        id: normalizeString(body?.id) || randomUUID(),
        name,
        is_active: body?.is_active !== false,
        // The fund rejects a claim without the authorization number (Meuhedet): the HMO pipeline
        // shows such a line as an exception until the number is filled in.
        requires_authorization_reference: body?.requires_authorization_reference === true,
        metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
      };

      const { data, error } = await withOrgScope(supabase, 'hmo_providers', orgId)
        .insert(payload)
        .select('id, name, is_active, requires_authorization_reference, metadata, created_at, updated_at')
        .maybeSingle();

      if (error) {
        if (error.code === '23505') {
          return respond(context, 409, { message: 'provider_already_exists' });
        }
        throw error;
      }

      await audit('money.hmo_provider_added', data.id, { is_active: data.is_active });
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 201, { providers, created: data });
    }

    if (method === 'POST' && entity === 'track') {
      const track = normalizeTrackPayload(body);
      if (!track.provider_id) {
        return respond(context, 400, { message: 'missing_provider_id' });
      }
      if (!track.name) {
        return respond(context, 400, { message: 'missing_track_name' });
      }
      if (!track.service_id) {
        return respond(context, 400, { message: 'missing_service_id' });
      }
      if (!track.payment_mode) {
        return respond(context, 400, { message: 'invalid_payment_mode' });
      }
      if (isTrackOfNoFund(track)) return respond(context, 400, FUND_PAYS_NOTHING);
      if (!track.default_post_coverage_policy) {
        return respond(context, 400, { message: 'invalid_default_post_coverage_policy' });
      }
      const createPrice = readTrackPriceVersion(body, track, { isNew: true });
      if (createPrice.error) {
        return respond(context, 400, trackPriceRefusal(createPrice.error));
      }
      const missingReference = await findMissingTrackReference(supabase, orgId, track);
      if (missingReference) return respond(context, 404, { message: missingReference });

      const { data, error } = await withOrgScope(supabase, 'hmo_provider_tracks', orgId)
        .insert({
          id: normalizeString(body?.id) || randomUUID(),
          ...track,
        })
        .select(TRACK_COLUMNS)
        .maybeSingle();

      if (error) {
        if (error.code === '23505') {
          return respond(context, 409, { message: 'track_already_exists' });
        }
        throw error;
      }

      const { error: priceError } = await saveTrackPriceVersion(supabase, orgId, {
        trackId: data.id,
        ...createPrice.value,
        actorUserId: authResult.data.user.id,
      });
      if (priceError) {
        // A track without a price would be offered in authorizations and charge nothing.
        const { error: removeError } = await withOrgScope(supabase, 'hmo_provider_tracks', orgId).delete().eq('id', data.id);
        if (removeError) context.log?.error?.('settings-medical-providers: failed to remove a track without a price', { message: removeError.message, trackId: data.id });
        throw priceError;
      }

      await audit('money.hmo_track_added', data.provider_id, { track_id: data.id, service_id: data.service_id });
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 201, { providers, created: data });
    }

    if (method === 'PUT' && entity === 'provider') {
      const id = normalizeString(body?.id);
      const name = normalizeString(body?.name);
      if (!id) {
        return respond(context, 400, { message: 'missing_provider_id' });
      }
      if (!name) {
        return respond(context, 400, { message: 'missing_provider_name' });
      }

      const { data, error } = await withOrgScope(supabase, 'hmo_providers', orgId)
        .update({
          name,
          is_active: body?.is_active !== false,
          // Changed only when sent, so an edit that does not show the setting keeps it.
          ...(typeof body?.requires_authorization_reference === 'boolean'
            ? { requires_authorization_reference: body.requires_authorization_reference }
            : {}),
          metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select('id, name, is_active, requires_authorization_reference, metadata, created_at, updated_at')
        .maybeSingle();

      if (error) {
        if (error.code === '23505') return respond(context, 409, { message: 'provider_already_exists' });
        throw error;
      }
      if (!data) {
        return respond(context, 404, { message: 'provider_not_found' });
      }

      await audit('money.hmo_provider_changed', data.id, { is_active: data.is_active });
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 200, { providers, updated: data });
    }

    if (method === 'PUT' && entity === 'track') {
      const id = normalizeString(body?.id);
      if (!id) {
        return respond(context, 400, { message: 'missing_track_id' });
      }
      const track = normalizeTrackPayload(body);
      if (!track.provider_id) {
        return respond(context, 400, { message: 'missing_provider_id' });
      }
      if (!track.name) {
        return respond(context, 400, { message: 'missing_track_name' });
      }
      if (!track.service_id) {
        return respond(context, 400, { message: 'missing_service_id' });
      }
      if (!track.payment_mode) {
        return respond(context, 400, { message: 'invalid_payment_mode' });
      }
      if (isTrackOfNoFund(track)) return respond(context, 400, FUND_PAYS_NOTHING);
      if (!track.default_post_coverage_policy) {
        return respond(context, 400, { message: 'invalid_default_post_coverage_policy' });
      }
      const priceVersion = readTrackPriceVersion(body, track, { isNew: false });
      if (priceVersion.error) {
        return respond(context, 400, trackPriceRefusal(priceVersion.error));
      }
      const missingReference = await findMissingTrackReference(supabase, orgId, track);
      if (missingReference) return respond(context, 404, { message: missingReference });

      const { data, error } = await withOrgScope(supabase, 'hmo_provider_tracks', orgId)
        .update({
          ...track,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .select(TRACK_COLUMNS)
        .maybeSingle();

      if (error) {
        if (error.code === '23505') return respond(context, 409, { message: 'track_already_exists' });
        throw error;
      }
      if (!data) {
        return respond(context, 404, { message: 'track_not_found' });
      }

      // A version is written only when the amounts differ from the ones in force on its date.
      // Nothing is re-priced on save: each lesson takes the amounts of its own date.
      let authorizationsNotFollowing = [];
      let newPriceDate = '';
      if (priceVersion.value) {
        const current = (await loadHmoTrackMap(supabase, [id], orgId)).get(id);
        if (!isSameAsTrackPriceOnDate(current?.price_versions || [], priceVersion.value)) {
          const { error: priceError } = await saveTrackPriceVersion(supabase, orgId, {
            trackId: id,
            ...priceVersion.value,
            actorUserId: authResult.data.user.id,
          });
          if (priceError) {
            throw priceError;
          }
          newPriceDate = priceVersion.value.effectiveDate;
          const notReached = authorizationsWithOwnAmounts(
            await loadHmoAuthorizations(supabase, { orgId, activeOnly: true }),
            id,
            priceVersion.value.effectiveDate,
          );
          // The student's name, so the screen can say whose authorization keeps its own amount.
          const { data: studentRows, error: studentError } = await selectInChunks(
            () => withOrgScope(supabase, 'students', orgId).select('id, client_profile:client_profiles(first_name, last_name)'),
            'id',
            Array.from(new Set(notReached.map((row) => row.student_id).filter(Boolean))),
          );
          if (studentError) {
            throw studentError;
          }
          const nameByStudentId = new Map((studentRows || []).map((row) => [
            row.id,
            [row.client_profile?.first_name, row.client_profile?.last_name].filter(Boolean).join(' ') || null,
          ]));
          authorizationsNotFollowing = notReached.map((row) => ({
            id: row.id,
            student_id: row.student_id,
            student_name: nameByStudentId.get(row.student_id) || null,
            authorization_reference: row.authorization_reference || null,
            expires_at: row.expires_at || null,
            covered_customer_charge_amount: row.covered_customer_charge_amount,
            covered_insurer_claim_amount: row.covered_insurer_claim_amount,
            post_coverage_customer_charge_amount: row.post_coverage_customer_charge_amount,
          }));
        }
      }

      await audit('money.hmo_track_changed', data.provider_id, {
        track_id: data.id, service_id: data.service_id, is_active: data.is_active, ...(newPriceDate ? { effective_date: newPriceDate } : {}),
      });
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 200, { providers, updated: data, authorizations_not_following: authorizationsNotFollowing });
    }

    if (method === 'DELETE' && entity === 'provider') {
      const id = normalizeString(body?.id);
      if (!id) {
        return respond(context, 400, { message: 'missing_provider_id' });
      }

      const [{ data: trackRows, error: trackError }, { data: authRows, error: authError }] = await Promise.all([
        withOrgScope(supabase, 'hmo_provider_tracks', orgId).select('id').eq('provider_id', id).limit(1),
        withOrgScope(supabase, 'hmo_authorizations', orgId).select('id').eq('provider_id', id).limit(1),
      ]);

      if (trackError && trackError.code !== '42P01') throw trackError;
      if (authError && authError.code !== '42P01') throw authError;
      if ((trackRows || []).length > 0 || (authRows || []).length > 0) {
        return respond(context, 409, { message: 'provider_in_use' });
      }

      const { data, error } = await withOrgScope(supabase, 'hmo_providers', orgId)
        .delete()
        .eq('id', id)
        .select('id')
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        return respond(context, 404, { message: 'provider_not_found' });
      }

      await audit('money.hmo_provider_removed', id, null);
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 200, { providers, deleted: { id } });
    }

    if (method === 'DELETE' && entity === 'track') {
      const id = normalizeString(body?.id);
      if (!id) {
        return respond(context, 400, { message: 'missing_track_id' });
      }

      const [{ data: authRows, error: authError }] = await Promise.all([
        withOrgScope(supabase, 'hmo_authorizations', orgId).select('id').eq('provider_track_id', id).limit(1),
      ]);

      if (authError && authError.code !== '42P01') throw authError;
      if ((authRows || []).length > 0) {
        return respond(context, 409, { message: 'track_in_use' });
      }

      const { data, error } = await withOrgScope(supabase, 'hmo_provider_tracks', orgId)
        .delete()
        .eq('id', id)
        .select('id, provider_id')
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        return respond(context, 404, { message: 'track_not_found' });
      }

      await audit('money.hmo_track_removed', data.provider_id, { track_id: id });
      const providers = await loadHmoProviders(supabase, { orgId });
      return respond(context, 200, { providers, deleted: { id } });
    }

    return respond(context, 400, { message: 'invalid_entity' });
  } catch (error) {
    context.log?.error?.('settings-medical-providers: request failed', { message: error?.message, code: error?.code });
    return respondWithTracking(context, req, supabase, 500, { message: error?.code === '42P01' ? 'schema_upgrade_required' : 'failed_to_manage_providers' }, { error, orgId });
  }
}
