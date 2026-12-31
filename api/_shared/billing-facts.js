/**
 * The live charges of a client, or of the whole organisation, for a period (stage 7 S5).
 *
 * `loadBillingFacts` reads the facts: the per-client rows come from the RPC `billing_charge_facts`
 * (filtered in the database, so no list of ids travels in a URL); the organisation-wide rows (the
 * service prices, the track amounts and the billing policies) come from their own paged loaders.
 * `computeLiveCharges` is pure: it runs the engine of billing-calculation.js over those facts.
 *
 * The caller authorises first (ensureMembership and its role check): the RPC trusts `orgId`.
 */
import {
  assignHmoCoverage,
  computeWallet,
  isBookableAuthorization,
  isInsideAuthorizationDates,
  resolveParticipantCharge,
  summarizeChargesByMonth,
} from './billing-calculation.js';
import { loadFinancePolicies } from './employee-finance.js';
import { normalizeAuthorizationRow } from './hmo.js';
import { listTrackPriceVersions, loadTrackPriceRows } from './hmo-track-prices.js';
import { isDateKey, localDateKey, resolveOrgTimeZone, todayKey } from './local-time.js';
import { normalizeString, withOrgScope } from './org-bff.js';
import { loadServicePriceRows } from './service-prices.js';

function optionalDate(value, name) {
  const date = normalizeString(value);
  if (!date) return null;
  if (!isDateKey(date)) throw new Error(`loadBillingFacts: ${name} must be a date key (YYYY-MM-DD)`);
  return date;
}

/**
 * Every fact the live charges of the period need.
 *
 * @param {any} client the service-role client
 * @param {string} orgId
 * @param {{ clientProfileId?: string|null, from?: string|null, to?: string|null }} [scope]
 *   no client: the whole organisation; no `from` / `to`: open on that side.
 */
export async function loadBillingFacts(client, orgId, { clientProfileId = null, from = null, to = null } = {}) {
  const org = normalizeString(orgId);
  if (!org) throw new Error('loadBillingFacts needs an org id');
  const [rpcResult, servicePriceRows, trackPriceRows, policies] = await Promise.all([
    client.rpc('billing_charge_facts', {
      p_org_id: org,
      p_client_profile_id: normalizeString(clientProfileId) || null,
      p_from: optionalDate(from, 'from'),
      p_to: optionalDate(to, 'to'),
      p_time_zone: resolveOrgTimeZone(org),
    }),
    loadServicePriceRows(client, org),
    loadTrackPriceRows(client, org),
    loadFinancePolicies(client, org, { asOf: todayKey() }),
  ]);
  if (rpcResult.error) throw rpcResult.error;
  const facts = rpcResult.data || {};
  return {
    participants: Array.isArray(facts.participants) ? facts.participants : [],
    authorizations: Array.isArray(facts.authorizations) ? facts.authorizations : [],
    submissions: Array.isArray(facts.submissions) ? facts.submissions : [],
    clientPriceRows: Array.isArray(facts.client_prices) ? facts.client_prices : [],
    moneyEvents: Array.isArray(facts.money_events) ? facts.money_events : [],
    clients: Array.isArray(facts.clients) ? facts.clients : [],
    servicePriceRows,
    trackPriceRows,
    policies,
  };
}

function toEngineRow(row, lessonDateOf) {
  return {
    in_period: row.in_period === true,
    instance: {
      id: row.lesson_instance_id,
      datetime_start: row.datetime_start,
      lesson_date: lessonDateOf(row.datetime_start),
      duration_minutes: row.duration_minutes,
      status: row.instance_status,
      service_id: row.service_id,
    },
    participant: {
      id: row.id,
      student_id: row.student_id,
      client_profile_id: row.client_profile_id,
      participant_status: row.participant_status,
      charge_waived_at: row.charge_waived_at,
      agreed_price_agorot: row.agreed_price_agorot,
    },
  };
}

/**
 * The charge of every participant in the period, and the totals per local month.
 * Rows outside the period are only there to count the HMO slots; they get no charge.
 */
export function computeLiveCharges(facts, { now = new Date() } = {}) {
  // Many lessons start at the same time, and finding a local date is the slowest step of the engine.
  const dates = new Map();
  const lessonDateOf = (start) => {
    if (!dates.has(start)) dates.set(start, localDateKey(start));
    return dates.get(start);
  };
  const rows = (facts?.participants || []).map((row) => toEngineRow(row, lessonDateOf));
  const authorizations = (facts?.authorizations || []).map((row) => normalizeAuthorizationRow(row, {
    trackPostCoveragePolicy: row.track_post_coverage_policy,
    trackPriceVersions: listTrackPriceVersions(facts?.trackPriceRows || [], row.provider_track_id),
  }));
  const coverage = assignHmoCoverage({ rows, authorizations, submissions: facts?.submissions || [], now });
  const waivedParticipantIds = new Set(rows
    .filter((row) => row.participant.charge_waived_at)
    .map((row) => row.participant.id));

  const charges = rows
    .filter((row) => row.in_period)
    .map((row) => resolveParticipantCharge({
      instance: row.instance,
      participant: row.participant,
      policies: facts?.policies || null,
      servicePriceRows: facts?.servicePriceRows || [],
      clientPriceRows: facts?.clientPriceRows || [],
      coverage: coverage.get(row.participant.id) || null,
      waivedParticipantIds,
      now,
    }));
  return { charges, months: summarizeChargesByMonth(charges) };
}

function lessonEnd(row) {
  const start = new Date(row?.datetime_start).getTime();
  return Number.isNaN(start) ? NaN : start + (Number(row?.duration_minutes) || 0) * 60000;
}

// A lesson ahead reserves a slot only on an active authorization, as a new booking does.
function reservesOn(authorization, row, dateKey) {
  return isBookableAuthorization(authorization)
    && normalizeString(authorization?.student_id) === normalizeString(row?.student_id)
    && normalizeString(authorization?.service_id) === normalizeString(row?.service_id)
    && isInsideAuthorizationDates(authorization, dateKey);
}

/**
 * How many lessons each HMO authorization has used and has reserved, from the live engine:
 * a used lesson is one the engine gives a slot (computeLiveCharges, `coverage_status` covered); a
 * reserved one is a scheduled lesson that has not ended, inside the authorization's dates, taken in
 * date order while slots remain. An authorization that ended (completed, expired) keeps the lessons it
 * used and has nothing to reserve or book. `authorizations` are the rows to report (their
 * `authorized_lessons` is the total); `facts` must hold every lesson of the student (no period).
 * Returns a Map of authorization id to { total_authorized_lessons, consumed_lessons,
 * reserved_lessons, available_lessons_to_book }.
 */
export function summarizeAuthorizationUsage(facts, { authorizations = [], now = new Date() } = {}) {
  const usage = new Map((authorizations || []).map((row) => [normalizeString(row.id), {
    total: Math.max(0, Math.round(Number(row?.authorized_lessons) || 0)),
    consumed: 0,
    reserved: 0,
    bookable: isBookableAuthorization(row),
  }]));
  // Every lesson counts here, also one outside the facts' period: a slot is taken whenever it is.
  const allRows = { ...facts, participants: (facts?.participants || []).map((row) => ({ ...row, in_period: true })) };
  const { charges } = computeLiveCharges(allRows, { now });
  for (const charge of charges) {
    const entry = usage.get(normalizeString(charge.hmo_authorization_id));
    if (entry && charge.coverage_status === 'covered') entry.consumed += 1;
  }
  const nowMs = now.getTime();
  const upcoming = (facts?.participants || [])
    .filter((row) => row.participant_status === 'scheduled' && row.instance_status !== 'cancelled' && lessonEnd(row) > nowMs)
    .sort((left, right) => `${left.datetime_start}`.localeCompare(`${right.datetime_start}`));
  for (const row of upcoming) {
    const dateKey = localDateKey(row.datetime_start);
    const matching = (authorizations || []).filter((authorization) => reservesOn(authorization, row, dateKey));
    if (matching.length !== 1) continue;
    const entry = usage.get(normalizeString(matching[0].id));
    if (entry && entry.consumed + entry.reserved < entry.total) entry.reserved += 1;
  }
  return new Map([...usage].map(([id, entry]) => [id, {
    total_authorized_lessons: entry.total,
    consumed_lessons: entry.consumed,
    reserved_lessons: entry.reserved,
    available_lessons_to_book: entry.bookable ? Math.max(0, entry.total - entry.consumed - entry.reserved) : 0,
  }]));
}

/**
 * The participants of one lesson whose live charge is blocked or has no price (the lesson dialog
 * warns after a save). `facts` must hold the lesson's day.
 */
export function lessonBillingWarnings(facts, lessonInstanceId, { now = new Date() } = {}) {
  const instanceId = normalizeString(lessonInstanceId);
  return computeLiveCharges(facts, { now }).charges
    .filter((charge) => charge.lesson_instance_id === instanceId && (charge.blocked || charge.missing_price))
    .map((charge) => ({
      participant_id: charge.lesson_participant_id,
      student_id: charge.student_id,
      client_profile_id: charge.client_profile_id,
      billing_status: 'blocked',
      billing_reason: charge.blocked || 'missing_service_price',
    }));
}

/** lessonBillingWarnings for a saved lesson: reads the facts of its local day, organisation-wide. */
export async function loadLessonBillingWarnings(client, orgId, lessonInstanceId, { now = new Date() } = {}) {
  const { data: instance, error } = await client
    .from('lesson_instances')
    .select('datetime_start')
    .eq('org_id', orgId)
    .eq('id', normalizeString(lessonInstanceId))
    .maybeSingle();
  if (error) throw error;
  if (!instance?.datetime_start) return [];
  const day = localDateKey(instance.datetime_start);
  const facts = await loadBillingFacts(client, orgId, { from: day, to: day });
  return lessonBillingWarnings(facts, lessonInstanceId, { now });
}

// A charge waiver is only for an absence: a participant moved to any other status loses it.
const WAIVABLE_STATUSES = new Set(['no_show', 'cancelled_student', 'cancelled_clinic']);

function definedFields(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

/**
 * The live charge of every participant of one lesson, now and after a change that is not saved:
 * the lesson's `instance` patch (`datetime_start`, `duration_minutes`, `service_id`, `status`) and
 * per-participant patches (`{ id, participant_status, charge_waived_at }`; leave `charge_waived_at`
 * out to keep the stored waiver while the participant stays absent). The lesson dialog and a
 * correction preview a change with it, so a preview shows the charge the wallet will show.
 * Returns a Map of participant id to `{ before, after }` (resolveParticipantCharge results).
 */
export function projectLessonCharges(facts, lessonInstanceId, change = {}, { now = new Date() } = {}) {
  const instanceId = normalizeString(lessonInstanceId);
  const lessonRows = (facts?.participants || []).filter((row) => row.lesson_instance_id === instanceId);
  const byParticipant = (charges) => new Map(charges
    .filter((charge) => charge.lesson_instance_id === instanceId)
    .map((charge) => [charge.lesson_participant_id, charge]));
  const before = byParticipant(computeLiveCharges(facts, { now }).charges);
  const after = byParticipant(computeLiveCharges(factsAfterChange(facts, instanceId, change), { now }).charges);
  return new Map(lessonRows.map((row) => [row.id, { before: before.get(row.id) || null, after: after.get(row.id) || null }]));
}

/** The facts as they would be after a change of one lesson that is not saved (see projectLessonCharges). */
function factsAfterChange(facts, instanceId, { instance = {}, participants = [] } = {}) {
  const patches = new Map((participants || [])
    .map((patch) => [normalizeString(patch?.id), patch])
    .filter(([id]) => id));
  const instancePatch = definedFields({
    datetime_start: instance?.datetime_start,
    duration_minutes: instance?.duration_minutes,
    service_id: instance?.service_id,
    instance_status: instance?.status,
  });
  return {
    ...facts,
    participants: (facts?.participants || []).map((row) => {
      if (row.lesson_instance_id !== instanceId) return row;
      const next = { ...row, ...instancePatch };
      const patch = patches.get(row.id);
      if (!patch) return next;
      const status = normalizeString(patch.participant_status) || row.participant_status;
      const waivedAt = Object.hasOwn(patch, 'charge_waived_at')
        ? patch.charge_waived_at || null
        : (WAIVABLE_STATUSES.has(status) ? row.charge_waived_at : null);
      return { ...next, participant_status: status, charge_waived_at: waivedAt };
    }),
  };
}

/**
 * What moving a lesson or changing its service does to the charges: one entry per participant,
 * `{ name, before, after }` (resolveParticipantCharge results). A lesson ahead is charged as if it
 * took place, because until it ends the engine charges nothing.
 * `lesson` is the saved lesson row; `target` holds the new `datetime_start`, `duration_minutes` and
 * `service_id`.
 */
export async function loadLessonChargeChanges(client, orgId, { lesson, target, now = new Date() }) {
  const { data, error } = await withOrgScope(client, 'lesson_participants', orgId)
    .select('client_profile_id')
    .eq('lesson_instance_id', lesson.id);
  if (error) throw error;
  const clientProfileIds = [...new Set(data.map((row) => row.client_profile_id))];
  const factsByClient = await Promise.all(clientProfileIds.map((clientProfileId) => loadBillingFacts(client, orgId, { clientProfileId })));
  const bothEnded = new Date(Math.max(now.getTime(), lessonEnd(lesson) + 1, lessonEnd(target) + 1));
  return factsByClient.flatMap((facts, index) => {
    const person = facts.clients.find((row) => row.id === clientProfileIds[index]);
    const name = [person?.first_name, person?.last_name].filter(Boolean).join(' ') || 'לקוח/ה';
    return [...projectLessonCharges(facts, lesson.id, { instance: target }, { now: bothEnded }).values()]
      .filter(({ before, after }) => before && after)
      .map(({ before, after }) => ({ name, before, after }));
  });
}

/** One participant's projection (projectLessonCharges); `{ before: null, after: null }` when absent. */
export function projectParticipantCharge(facts, participantId, {
  participantStatus,
  chargeWaivedAt = null,
  instanceStatus = null,
} = {}, { now = new Date() } = {}) {
  const id = normalizeString(participantId);
  const row = (facts?.participants || []).find((candidate) => candidate.id === id);
  if (!row) return { before: null, after: null };
  return projectLessonCharges(facts, row.lesson_instance_id, {
    instance: { status: instanceStatus },
    participants: [{ id, participant_status: participantStatus, charge_waived_at: chargeWaivedAt || null }],
  }, { now }).get(id);
}

/**
 * What marking one participant leaves: the client's charge now and after the mark, and the quota of the
 * fund's authorization on the lesson's date.
 * `quota` is null with no authorization; `takes_lesson` says this lesson uses one, `used` counts it.
 * `change` is projectParticipantCharge's. `facts` must hold every lesson of the client (no period).
 */
export function projectMarkCharge(facts, participantId, change = {}, { now = new Date() } = {}) {
  const id = normalizeString(participantId);
  const row = (facts?.participants || []).find((candidate) => candidate.id === id);
  if (!row) return { before: null, after: null, quota: null };
  const { before, after } = projectParticipantCharge(facts, id, change, { now });
  const authorization = (facts?.authorizations || []).find((candidate) => candidate.id === after?.hmo_authorization_id);
  if (!authorization) return { before, after, quota: null };
  const saved = factsAfterChange(facts, row.lesson_instance_id, {
    instance: { status: change.instanceStatus },
    participants: [{ id, participant_status: change.participantStatus, charge_waived_at: change.chargeWaivedAt || null }],
  });
  const usage = summarizeAuthorizationUsage(saved, { authorizations: [authorization], now }).get(normalizeString(authorization.id));
  return {
    before,
    after,
    quota: {
      takes_lesson: after.coverage_status === 'covered',
      exhausted: after.coverage_status === 'post_coverage',
      used: usage.consumed_lessons,
      total: usage.total_authorized_lessons,
    },
  };
}

const PAYMENT_SOURCE_TYPES = new Set(['manual_payment']);

/**
 * A ledger money row as computeWallet reads it. A reversal cancels the row it reverses; a payment
 * received adds; any other row is an adjustment, signed by its direction (CREDIT adds to the
 * client's balance, DEBIT takes from it).
 */
export function toMoneyEvent(row) {
  const amount = Math.abs(Math.round(Number(row?.amount) || 0));
  if (row?.reverses_transaction_id) return { id: row.id, kind: 'reversal', reverses_id: row.reverses_transaction_id, amount };
  const credit = String(row?.direction || '').toUpperCase() === 'CREDIT';
  if (credit && PAYMENT_SOURCE_TYPES.has(String(row?.source_type || ''))) return { id: row.id, kind: 'payment', amount };
  return { id: row.id, kind: 'adjustment', amount: credit ? amount : -amount };
}

/**
 * One wallet per client profile: the money events against the live charges. Give it the charges of
 * all time (loadBillingFacts with no period): the balance is never limited to a period.
 */
export function computeClientWallets(facts, charges) {
  const byClient = new Map();
  const entry = (clientProfileId) => {
    if (!byClient.has(clientProfileId)) byClient.set(clientProfileId, { moneyEvents: [], charges: [] });
    return byClient.get(clientProfileId);
  };
  for (const row of facts?.moneyEvents || []) {
    if (row?.client_profile_id) entry(row.client_profile_id).moneyEvents.push(toMoneyEvent(row));
  }
  for (const charge of charges || []) {
    if (charge?.client_profile_id) entry(charge.client_profile_id).charges.push(charge);
  }
  const wallets = new Map();
  for (const [clientProfileId, { moneyEvents, charges: clientCharges }] of byClient) {
    wallets.set(clientProfileId, computeWallet({ moneyEvents, charges: clientCharges }));
  }
  return wallets;
}
