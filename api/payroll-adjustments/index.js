// @ts-check
/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { createActorClient } from '../_shared/history-actor.js';
import {
  ensureMembership,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import { parseJsonBodyWithLimit } from '../_shared/validation.js';
import {
  FINANCE_CORRECTION_TYPES,
  canManageEmployeeOps,
  isYmdDate,
  listFinanceCorrections,
  resolveEmployeeRecord,
} from '../_shared/employee-finance.js';
import { logMoneyAudit } from '../_shared/money-audit.js';
import { assertAgorot, FINANCE_LIMITS } from '../_shared/currency.js';
import { insertOnceByKey } from '../_shared/insert-once.js';
import { withUserMessage } from '../_shared/user-message.js';

const MAX_BODY_BYTES = 48 * 1024;
const CORRECTION_COLUMNS = 'id, employee_id, correction_type, amount, effective_date, notes, created_by, updated_by, created_at, updated_at, metadata';

function normalizeCorrectionType(value) {
  const normalized = normalizeString(value).toLowerCase();
  return FINANCE_CORRECTION_TYPES.has(normalized) ? normalized : '';
}

export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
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
  } catch (authError) {
    context.log?.error?.('payroll-adjustments failed to validate token', { message: authError?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  const supabase = createActorClient(adminConfig, { userId, requestId: context.invocationId });
  const body = method === 'GET'
    ? {}
    : parseJsonBodyWithLimit(req, MAX_BODY_BYTES, { mode: 'observe', context, endpoint: 'payroll-adjustments' });
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role = null;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('payroll-adjustments failed to verify membership', { message: membershipError?.message });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId });
  }
  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (!canManageEmployeeOps(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  if (method === 'GET') {
    const employeeId = normalizeString(req?.query?.employee_id);
    const startDate = normalizeString(req?.query?.start_date);
    const endDate = normalizeString(req?.query?.end_date);
    try {
      const entries = await listFinanceCorrections(supabase, orgId, {
        employeeId,
        startDate: isYmdDate(startDate) ? startDate : '',
        endDate: isYmdDate(endDate) ? endDate : '',
      });
      return respond(context, 200, { entries });
    } catch (loadError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_adjustments', error: loadError, orgId, userId });
    }
  }

  const audit = (eventType, row) => logMoneyAudit(supabase, {
    orgId, userId, eventType, resourceType: 'instructor', resourceId: row.employee_id,
    details: { amount: row.amount, correction_type: row.correction_type, effective_date: row.effective_date },
  });

  if (method === 'POST' || method === 'PUT') {
    const employeeId = normalizeString(body?.employee_id);
    const correctionType = normalizeCorrectionType(body?.correction_type);
    const effectiveDate = normalizeString(body?.effective_date);
    let amount;
    try {
      amount = assertAgorot(Math.abs(Number(body?.amount)), 'amount');
    } catch (err) {
      return respond(context, 400, { message: err.message });
    }
    if (amount > FINANCE_LIMITS.MAX_ADJUSTMENT_AGOROT) {
      return respond(context, 400, { message: 'adjustment_exceeds_maximum' });
    }
    // Restore sign — payroll adjustments can be negative
    if (Number(body?.amount) < 0) amount = -amount;

    if (!employeeId) {
      return respond(context, 400, { message: 'missing_employee_id' });
    }
    if (!correctionType) {
      return respond(context, 400, { message: 'invalid_correction_type' });
    }
    // Pay adds the amount as it is, so its sign must say what its name says.
    if ((correctionType === 'bonus' && amount < 0) || (correctionType === 'deduction' && amount > 0)) {
      return respond(context, 400, withUserMessage({
        message: correctionType === 'bonus' ? 'סכום של בונוס חייב להיות חיובי. להורדה מהשכר יש לבחור "ניכוי".' : 'ניכוי חייב להוריד מהשכר. להוספה לשכר יש לבחור "בונוס".',
        code: 'correction_sign_mismatch',
      }));
    }
    if (!isYmdDate(effectiveDate)) {
      return respond(context, 400, { message: 'invalid_effective_date' });
    }

    // An employee of another organisation is not found, like an id that does not exist.
    const targetEmployee = await resolveEmployeeRecord(supabase, orgId, { employeeId, userId, canManageAll: true });
    if (targetEmployee.error === 'employee_not_found') {
      return respond(context, 404, { message: 'employee_not_found' });
    }
    if (targetEmployee.error) {
      context.log?.error?.('payroll-adjustments failed to resolve employee', { employeeId, message: targetEmployee.error?.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_employee', error: targetEmployee.error, orgId, userId });
    }

    const payload = {
      employee_id: employeeId,
      correction_type: correctionType,
      amount,
      effective_date: effectiveDate,
      notes: normalizeString(body?.notes) || null,
      updated_by: userId,
      updated_at: new Date().toISOString(),
      metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
    };

    if (method === 'POST') {
      payload.created_by = userId;
      payload.created_at = new Date().toISOString();
      try {
        // One bonus or deduction per key the form sends: a retry gets the row already saved.
        const { row, duplicate } = await insertOnceByKey(supabase, orgId, 'finance_corrections', payload, {
          idempotencyKey: normalizeString(body?.idempotency_key) || null,
          columns: CORRECTION_COLUMNS,
        });
        if (!duplicate) await audit('money.pay_correction_added', row);
        return respond(context, duplicate ? 200 : 201, row);
      } catch (error) {
        context.log?.error?.('payroll-adjustments failed to create correction', { message: error?.message });
        return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_create_adjustment', error, orgId, userId });
      }
    }

    const id = normalizeString(body?.id);
    if (!id) {
      return respond(context, 400, { message: 'missing_adjustment_id' });
    }

    const { data, error } = await withOrgScope(supabase, 'finance_corrections', orgId)
      .update(payload)
      .eq('id', id)
      .select(CORRECTION_COLUMNS)
      .maybeSingle();

    if (error) {
      context.log?.error?.('payroll-adjustments failed to update correction', { message: error.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_update_adjustment', error, orgId, userId });
    }
    if (!data) {
      return respond(context, 404, { message: 'adjustment_not_found' });
    }

    await audit('money.pay_correction_changed', data);
    return respond(context, 200, data);
  }

  if (method === 'DELETE') {
    const id = normalizeString(body?.id);
    if (!id) {
      return respond(context, 400, { message: 'missing_adjustment_id' });
    }

    const { data, error } = await withOrgScope(supabase, 'finance_corrections', orgId)
      .delete()
      .eq('id', id)
      .select(CORRECTION_COLUMNS)
      .maybeSingle();

    if (error) {
      context.log?.error?.('payroll-adjustments failed to delete correction', { message: error.message });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_delete_adjustment', error, orgId, userId });
    }
    if (!data) {
      return respond(context, 404, { message: 'adjustment_not_found' });
    }

    await audit('money.pay_correction_removed', data);
    return respond(context, 200, { id, deleted: true });
  }

  return respond(context, 405, { message: 'method_not_allowed' });
}
