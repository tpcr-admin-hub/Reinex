// @ts-check
/* eslint-env node */
import { coerceAgorot, FINANCE_LIMITS } from './currency.js';
import { insertOnce, insertOnceByKey } from './insert-once.js';
import { isRecordInstant } from './local-time.js';
import { normalizeString, withOrgScope } from './org-bff.js';

const STUDENT_ACCOUNT_TYPE = 'student';
const CLIENT_ACCOUNT_TYPE = 'client_profile';
const HMO_ACCOUNT_TYPE = 'hmo_provider';
const ACCOUNT_COLUMN_BY_TYPE = {
  student: 'student_id',
  client_profile: 'client_profile_id',
  hmo_provider: 'hmo_provider_id',
};
const MANUAL_CREDIT_SOURCE_TYPES = new Set(['manual_payment', 'hmo_invoice_payment', 'opening_balance', 'migration']);
const MANUAL_DEBIT_SOURCE_TYPES = new Set(['manual_adjustment', 'opening_balance', 'migration']);
const REVERSIBLE_SOURCE_TYPES = new Set(['manual_payment', 'manual_adjustment', 'hmo_invoice_payment', 'opening_balance', 'migration']);
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAccountType(value) {
  const normalized = normalizeString(value).toLowerCase();
  return ACCOUNT_COLUMN_BY_TYPE[normalized] ? normalized : '';
}

function normalizeDirection(value) {
  const normalized = normalizeString(value).toUpperCase();
  return normalized === 'DEBIT' || normalized === 'CREDIT' ? normalized : '';
}

function resolveReversalDirectionOrThrow(originalRow) {
  const originalId = normalizeString(originalRow?.id);
  if (!originalId) {
    throw new Error('invalid_reversal_target_missing_original_id');
  }

  const originalDirection = normalizeDirection(originalRow?.direction);
  if (!originalDirection) {
    throw new Error('invalid_reversal_target_missing_direction');
  }

  return originalDirection === 'DEBIT' ? 'CREDIT' : 'DEBIT';
}

function normalizeReasonCode(value, fallback = 'manual_rebuild') {
  return normalizeString(value).toLowerCase() || fallback;
}

/** The instant of a typed date; no date is now. A date that is not one is refused, never replaced. */
function toIsoOrNow(value, clock) {
  const candidate = normalizeString(value);
  if (!candidate) return clock();
  if (!isRecordInstant(candidate)) throw new Error('invalid_effective_date');
  return new Date(candidate).toISOString();
}

// The UTC instant where a local period day starts, or where it ends (exclusive: the next local
// midnight), so a lesson charge at 00:30 Israel time on the 1st belongs to that month's period.
async function loadStudentProfileMap(tenantClient, orgId, studentIds = []) {
  const ids = Array.from(new Set((studentIds || []).map((value) => normalizeString(value)).filter(Boolean)));
  const normalizedOrgId = normalizeString(orgId);
  if (ids.length === 0 || !normalizedOrgId) {
    return new Map();
  }

  const { data, error } = await tenantClient
    .from('students')
    .select(`
      id,
      client_profile_id,
      client_profile:client_profiles(
        id,
        first_name,
        middle_name,
        last_name
      )
    `)
    .eq('org_id', normalizedOrgId)
    .in('id', ids);

  if (error) {
    throw error;
  }

  return new Map((data || []).map((row) => {
    const profile = row?.client_profile || null;
    const fullName = [profile?.first_name, profile?.middle_name, profile?.last_name].filter(Boolean).join(' ').trim();
    return [row.id, {
      ...row,
      full_name: fullName || 'תלמיד',
    }];
  }));
}

async function loadClientProfileMap(tenantClient, orgId, clientProfileIds = []) {
  const ids = Array.from(new Set((clientProfileIds || []).map((value) => normalizeString(value)).filter(Boolean)));
  const normalizedOrgId = normalizeString(orgId);
  if (ids.length === 0 || !normalizedOrgId) {
    return new Map();
  }

  const { data, error } = await tenantClient
    .from('client_profiles')
    .select('id')
    .eq('org_id', normalizedOrgId)
    .in('id', ids);

  if (error) {
    throw error;
  }

  return new Map((data || []).map((row) => [row.id, row]));
}

async function resolveLedgerAccount(tenantClient, orgId, accountType, accountRefId) {
  const normalizedOrgId = normalizeString(orgId);
  const normalizedType = normalizeAccountType(accountType);
  const normalizedRefId = normalizeString(accountRefId);
  if (!normalizedOrgId || !normalizedType || !normalizedRefId) {
    throw new Error('invalid_ledger_account_target');
  }

  let clientProfileId = null;
  let studentId = null;
  let hmoProviderId = null;

  if (normalizedType === STUDENT_ACCOUNT_TYPE) {
    const studentMap = await loadStudentProfileMap(tenantClient, normalizedOrgId, [normalizedRefId]);
    const student = studentMap.get(normalizedRefId) || null;
    if (!student?.client_profile_id) {
      throw new Error('ledger_account_target_not_found');
    }
    clientProfileId = normalizeString(student.client_profile_id);
    studentId = normalizedRefId;
  } else if (normalizedType === CLIENT_ACCOUNT_TYPE) {
    const clientProfileMap = await loadClientProfileMap(tenantClient, normalizedOrgId, [normalizedRefId]);
    if (!clientProfileMap.has(normalizedRefId)) {
      throw new Error('ledger_account_target_not_found');
    }
    clientProfileId = normalizedRefId;
  } else if (normalizedType === HMO_ACCOUNT_TYPE) {
    const { data: provider, error: providerError } = await tenantClient
      .from('hmo_providers')
      .select('id')
      .eq('org_id', normalizedOrgId)
      .eq('id', normalizedRefId)
      .maybeSingle();
    if (providerError) {
      throw providerError;
    }
    if (!provider?.id) {
      throw new Error('ledger_account_target_not_found');
    }
    hmoProviderId = normalizedRefId;
  }

  const buildAccountQuery = () => {
    const query = tenantClient
      .from('ledger_accounts')
      .select('id, org_id, account_type, client_profile_id, student_id, hmo_provider_id, service_id, metadata')
      .eq('org_id', normalizedOrgId)
      .eq('account_type', normalizedType);
    if (normalizedType === STUDENT_ACCOUNT_TYPE) return query.eq('student_id', studentId);
    if (normalizedType === CLIENT_ACCOUNT_TYPE) return query.eq('client_profile_id', clientProfileId).is('student_id', null);
    return query.eq('hmo_provider_id', hmoProviderId);
  };

  const toAccount = (row) => ({
    id: row.id,
    accountType: normalizedType,
    accountRefId: normalizedRefId,
    clientProfileId: row.client_profile_id || clientProfileId || null,
    studentId: row.student_id || studentId || null,
    hmoProviderId: row.hmo_provider_id || hmoProviderId || null,
  });

  const { data: existingAccount, error: existingAccountError } = await buildAccountQuery().maybeSingle();

  if (existingAccountError) {
    throw existingAccountError;
  }

  if (existingAccount?.id) {
    return toAccount(existingAccount);
  }

  const { data, error } = await tenantClient
    .from('ledger_accounts')
    .insert({
      org_id: normalizedOrgId,
      account_type: normalizedType,
      client_profile_id: clientProfileId,
      student_id: studentId,
      hmo_provider_id: hmoProviderId,
      service_id: null,
      metadata: {},
    })
    .select('id, org_id, account_type, client_profile_id, student_id, hmo_provider_id, service_id, metadata')
    .single();

  // Another request opened the same account between the read and this insert: both use that one.
  if (error?.code === '23505') {
    const { data: openedAccount, error: openedAccountError } = await buildAccountQuery().single();
    if (openedAccountError) throw openedAccountError;
    return toAccount(openedAccount);
  }
  if (error) {
    throw error;
  }
  return toAccount(data);
}

/** Whether a hand-entered row of this direction may have this source type. */
function isManualSourceType(direction, sourceType) {
  const normalizedSourceType = normalizeString(sourceType).toLowerCase();
  if (direction === 'CREDIT') return MANUAL_CREDIT_SOURCE_TYPES.has(normalizedSourceType);
  if (direction === 'DEBIT') return MANUAL_DEBIT_SOURCE_TYPES.has(normalizedSourceType);
  return false;
}

// A payment, refund or manual adjustment is saved once per idempotency key: the form sends one key
// per entry it confirms, and a second submit returns the row already saved (insert-once.js; the
// unique index is ledger_transactions_idempotency_uidx).
async function appendManualTransactionOnce(tenantClient, orgId, payload, idempotencyKey) {
  const { row, duplicate } = await insertOnceByKey(tenantClient, orgId, 'ledger_transactions', payload, {
    idempotencyKey: normalizeString(idempotencyKey) || null,
  });
  return { transaction: row, duplicate };
}

function buildManualTransactionPayload({
  orgId,
  target,
  direction,
  amount,
  effectiveAt,
  clock,
  sourceType,
  sourceId = null,
  externalReference = null,
  notes = null,
  actorUserId = null,
  metadata = {},
  serviceMonth = null,
}) {
  const normalizedDirection = normalizeDirection(direction);
  if (!orgId || !target?.accountType || !isManualSourceType(normalizedDirection, sourceType)) {
    throw new Error('invalid_manual_ledger_payload');
  }

  const normalizedSourceType = normalizeString(sourceType).toLowerCase();
  const normalizedExternalReference = normalizeString(externalReference) || null;
  const normalizedNotes = normalizeString(notes) || null;
  const timestamp = toIsoOrNow(effectiveAt, clock);

  return {
    org_id: orgId,
    client_profile_id: target.clientProfileId,
    student_id: target.studentId,
    amount: coerceAgorot(amount),
    invoice_id: null,
    invoice_link: null,
    notes: normalizedNotes,
    ledger_account_id: target.id,
    direction: normalizedDirection,
    effective_at: timestamp,
    source_type: normalizedSourceType,
    source_id: sourceId,
    lesson_instance_id: null,
    lesson_participant_id: null,
    hmo_provider_id: target.hmoProviderId,
    hmo_authorization_id: null,
    service_id: null,
    rate_source: normalizedSourceType === 'opening_balance'
      ? 'opening_balance'
      : (normalizedSourceType === 'migration' ? 'migration' : 'manual'),
    reverses_transaction_id: null,
    external_reference: normalizedExternalReference,
    // The month of lessons a payment from a fund pays for (the first day of that month).
    service_month: serviceMonth || null,
    metadata: {
      ...(isPlainObject(metadata) ? metadata : {}),
      actor_user_id: actorUserId || null,
      ledger_target_type: target.accountType,
      ledger_target_ref_id: target.accountRefId,
    },
  };
}

export default class BillingLedgerService {
  constructor({ tenantClient, orgId = '', clock = () => new Date().toISOString(), logger = null }) {
    this.tenantClient = tenantClient;
    this.orgId = normalizeString(orgId);
    this.clock = clock;
    this.logger = logger && typeof logger.info === 'function'
      ? logger
      : {
        info: (...args) => console.info(...args),
        warn: (...args) => console.warn(...args),
        error: (...args) => console.error(...args),
      };
  }

  async appendManualCredit({
    accountType,
    accountRefId,
    amount,
    effectiveAt,
    actorUserId,
    sourceType,
    sourceId = null,
    externalReference = null,
    notes = null,
    metadata = {},
    idempotencyKey = null,
    serviceMonth = null,
  }) {
    if (!MANUAL_CREDIT_SOURCE_TYPES.has(normalizeString(sourceType))) {
      throw new Error('invalid_manual_credit_source_type');
    }
    const coercedAmount = coerceAgorot(amount);
    if (!Number.isFinite(coercedAmount) || coercedAmount <= 0) {
      throw new Error('amount_must_be_positive_integer');
    }
    if (coercedAmount > FINANCE_LIMITS.MAX_LEDGER_AMOUNT_AGOROT) {
      throw new Error('amount_too_large');
    }

    const ledgerTarget = await resolveLedgerAccount(this.tenantClient, this.orgId, accountType, accountRefId);
    const { transaction, duplicate } = await appendManualTransactionOnce(this.tenantClient, this.orgId, buildManualTransactionPayload({
      orgId: this.orgId,
      target: ledgerTarget,
      direction: 'CREDIT',
      amount: coercedAmount,
      effectiveAt,
      clock: this.clock,
      sourceType,
      sourceId,
      externalReference,
      notes,
      actorUserId,
      metadata,
      serviceMonth,
    }), idempotencyKey);
    return { transactionId: transaction.id, duplicate };
  }

  async appendManualDebit({
    accountType,
    accountRefId,
    amount,
    effectiveAt,
    actorUserId,
    sourceType,
    sourceId = null,
    externalReference = null,
    notes = null,
    metadata = {},
    idempotencyKey = null,
  }) {
    if (!MANUAL_DEBIT_SOURCE_TYPES.has(normalizeString(sourceType))) {
      throw new Error('invalid_manual_debit_source_type');
    }
    const coercedAmount = coerceAgorot(amount);
    if (!Number.isFinite(coercedAmount) || coercedAmount <= 0) {
      throw new Error('amount_must_be_positive_integer');
    }
    if (coercedAmount > FINANCE_LIMITS.MAX_LEDGER_AMOUNT_AGOROT) {
      throw new Error('amount_too_large');
    }

    const ledgerTarget = await resolveLedgerAccount(this.tenantClient, this.orgId, accountType, accountRefId);
    const { transaction, duplicate } = await appendManualTransactionOnce(this.tenantClient, this.orgId, buildManualTransactionPayload({
      orgId: this.orgId,
      target: ledgerTarget,
      direction: 'DEBIT',
      amount: coercedAmount,
      effectiveAt,
      clock: this.clock,
      sourceType,
      sourceId,
      externalReference,
      notes,
      actorUserId,
      metadata,
    }), idempotencyKey);
    return { transactionId: transaction.id, duplicate };
  }

  async reverseTransaction({
    transactionId,
    actorUserId,
    reasonCode,
    effectiveAt = null,
    notes = null,
    sourceType = 'reversal',
    sourceId = null,
    metadata = {},
  }) {
    const { data: original, error } = await withOrgScope(this.tenantClient, 'ledger_transactions', this.orgId)
      .select('*')
      .eq('id', transactionId)
      .maybeSingle();

    if (error) {
      throw error;
    }
    if (!original?.id || !REVERSIBLE_SOURCE_TYPES.has(normalizeString(original.source_type))) {
      throw new Error('transaction_not_reversible');
    }

    const reversalDirection = resolveReversalDirectionOrThrow(original);
    const reversalRow = {
      ledger_account_id: original.ledger_account_id,
      direction: reversalDirection,
      amount: coerceAgorot(original.amount),
      effective_at: toIsoOrNow(effectiveAt || original.effective_at, this.clock),
      source_type: normalizeString(sourceType) || 'reversal',
      source_id: sourceId,
      lesson_instance_id: original.lesson_instance_id || null,
      lesson_participant_id: original.lesson_participant_id || null,
      student_id: original.student_id || null,
      client_profile_id: original.client_profile_id || null,
      hmo_provider_id: original.hmo_provider_id || null,
      hmo_authorization_id: original.hmo_authorization_id || null,
      service_id: original.service_id || null,
      rate_source: original.rate_source || 'manual',
      reverses_transaction_id: original.id,
      external_reference: null,
      notes: normalizeString(notes) || `Reversal: ${normalizeReasonCode(reasonCode)}`,
      metadata: {
        ...(isPlainObject(metadata) ? metadata : {}),
        reason_code: normalizeReasonCode(reasonCode),
        actor_user_id: actorUserId || null,
      },
    };
    // A row is reversed once: a second cancellation returns the reversal already saved (the unique
    // index ledger_transactions_reversal_uidx stops two that arrive together).
    const { row: reversal, duplicate } = await insertOnce({
      find: async () => {
        const { data, error: lookupError } = await withOrgScope(this.tenantClient, 'ledger_transactions', this.orgId)
          .select('id')
          .eq('reverses_transaction_id', original.id)
          .maybeSingle();
        if (lookupError) throw lookupError;
        return data || null;
      },
      insert: () => withOrgScope(this.tenantClient, 'ledger_transactions', this.orgId).insert(reversalRow).select('id').single(),
    });

    return {
      originalTransactionId: transactionId,
      reversalTransactionId: reversal.id,
      duplicate: Boolean(duplicate),
      amount: reversalRow.amount,
      clientProfileId: reversalRow.client_profile_id,
      hmoProviderId: reversalRow.hmo_provider_id,
    };
  }

}
