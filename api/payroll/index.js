/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  normalizeString,
  readEnv,
  respond,
  resolveOrgId,
  withOrgScope,
} from '../_shared/org-bff.js';
import {
  canManageEmployeeOps,
  isYmdDate,
  loadFinancePolicies,

} from '../_shared/employee-finance.js';
import { firstDayOfMonth, lastDayOfMonth, todayKey } from '../_shared/local-time.js';
import { coerceAgorot } from '../_shared/currency.js';
import { computeEmployeesPay } from '../_shared/pay-calculation.js';
import { loadRateHistoryRows } from '../_shared/rate-history.js';

function roundCurrency(value) {
  return coerceAgorot(value);
}

/** Whether a month has anything of the employee's: work, leave, salary or a correction. */
function hasPayFacts(row) {
  return row.total_amount !== 0
    || row.lesson_count > 0
    || row.attendance_minutes > 0
    || row.monthly_salary_amount !== 0
    || row.leave_breakdown.paid_days > 0
    || row.corrections.length > 0;
}

export default async function (context, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    return respond(context, 405, { message: 'method_not_allowed' });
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

  const supabase = createSupabaseAdminClient(adminConfig);
  let authResult;
  try {
    authResult = await supabase.auth.getUser(authorization.token);
  } catch (authError) {
    context.log?.error?.('payroll failed to validate token', { message: authError?.message });
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }
  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  const orgId = resolveOrgId(req, {});
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role = null;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('payroll failed to verify membership', { message: membershipError?.message });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId });
  }
  if (!role) {
    return respond(context, 403, { message: 'forbidden' });
  }

  // Pay is the office's: an instructor does not see money, their own included.
  if (!canManageEmployeeOps(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }
  const employeeId = normalizeString(req?.query?.employee_id);
  const startDate = normalizeString(req?.query?.start_date);
  const endDate = normalizeString(req?.query?.end_date);
  const defaultDate = todayKey();
  const resolvedStart = isYmdDate(startDate) ? startDate : firstDayOfMonth(defaultDate);
  const resolvedEnd = isYmdDate(endDate) ? endDate : lastDayOfMonth(resolvedStart);
  // Each lesson and leave day is valued by the policies on its own date (policies.onDate); the
  // leave_pay_policy echoed in the response is the one in force at the end of the period.
  const policies = await loadFinancePolicies(supabase, orgId, { asOf: resolvedEnd });

  let employeesQuery = withOrgScope(supabase, 'Employees', orgId)
    .select('id, user_id, first_name, last_name, employee_id, employee_type, start_date, end_date, is_active, annual_leave_days, working_days')
    .order('first_name', { ascending: true });
  if (employeeId) {
    employeesQuery = employeesQuery.eq('id', employeeId);
  }
  const { data: employeeRows, error: employeesError } = await employeesQuery;
  if (employeesError) {
    context.log?.error?.('payroll failed to load employees', { message: employeesError.message });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_employees', error: employeesError, orgId, userId });
  }
  const employees = employeeRows || [];

  const rateRows = await loadRateHistoryRows(supabase, orgId, {
    employeeIds: employees.map((row) => row.id),
  });
  const includeDetails = ['1', 'true'].includes(normalizeString(req?.query?.details).toLowerCase());
  const now = new Date();
  let previews = [];
  try {
    // One load of the organisation's facts for every employee, not a round of reads per employee.
    previews = await computeEmployeesPay(supabase, orgId, {
      employees,
      startDate: resolvedStart,
      endDate: resolvedEnd,
      policies,
      rateRows,
      now,
      includeDetails,
    });
  } catch (payError) {
    context.log?.error?.('payroll failed to compute pay', { message: payError?.message });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_compute_pay', error: payError, orgId, userId });
  }

  // A disabled employee is listed in the months that have something of theirs: what they earned before
  // leaving is still owed.
  previews = previews.filter((row) => row.is_active || hasPayFacts(row));

  const totals = previews.reduce((acc, row) => ({
    base_amount: roundCurrency(acc.base_amount + row.base_amount),
    paid_leave_amount: roundCurrency(acc.paid_leave_amount + row.paid_leave_amount),
    correction_amount: roundCurrency(acc.correction_amount + row.correction_amount),
    total_amount: roundCurrency(acc.total_amount + row.total_amount),
  }), {
    base_amount: 0,
    paid_leave_amount: 0,
    correction_amount: 0,
    total_amount: 0,
  });

  return respond(context, 200, {
    period_start: resolvedStart,
    leave_pay_policy: policies.leavePayPolicy,
    period_end: resolvedEnd,
    employees: previews,
    totals,
  });
}
