/**
 * Money rows and authorizations when the same request arrives twice, against a local Supabase stack:
 * the unique indexes and the exclusion constraint of migration 0025, through the API. Two requests
 * sent together leave one pay correction, one leave balance change, one reversal and one active
 * authorization. Also: an authorization with submitted lessons is not cancelled, and a rejected line
 * can be submitted again on an authorization that was completed.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY. Seeds a new org on
 * each run and refuses any Supabase URL that is not on this machine.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import leaveHandler from '../../api/employee-leave/index.js';
import markHandler from '../../api/calendar-attendance/index.js';
import attendanceHandler from '../../api/employee-attendance/index.js';
import ratesHandler from '../../api/employee-rates/index.js';
import auditLogHandler from '../../api/audit-log/index.js';
import billingHandler from '../../api/billing/index.js';
import authorizationsHandler from '../../api/hmo-authorizations/index.js';
import adjustmentsHandler from '../../api/payroll-adjustments/index.js';
import instructorsHandler from '../../api/instructors/index.js';
import payrollHandler from '../../api/payroll/index.js';
import BillingLedgerService from '../../api/_shared/BillingLedgerService.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('money-once seeds data; it runs only against a local Supabase stack.');
  process.exit(1);
}

// Seeding is the system's change: history_log needs an actor (api/_shared/history-actor.js).
const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });

async function insertRow(table, row) {
  const { data, error } = await admin.from(table).insert(row).select('*').single();
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data;
}

async function rowsOf(table, orgId, columns = 'id') {
  const { data, error } = await admin.from(table).select(columns).eq('org_id', orgId);
  assert.ifError(error);
  return data;
}

// What this file created; the after hook removes it (cleanup-test-orgs.js).
const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

describe('one row per request, also when two arrive together (local stack)', () => {
  const seed = {};

  async function call(handler, method, body, query = {}) {
    const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log: Object.assign(() => {}, { error: () => {}, warn: () => {}, info: () => {} }), res: null, bindingData: {} };
    await handler(context, {
      method,
      headers: { authorization: `Bearer ${seed.token}`, 'x-org-id': seed.orgId },
      query: { org_id: seed.orgId, ...query },
      params: {},
      body: { org_id: seed.orgId, ...body },
    });
    const responseBody = context.res?.body;
    return { status: context.res?.status ?? 200, body: typeof responseBody === 'string' ? JSON.parse(responseBody) : responseBody };
  }

  const authorization = (overrides = {}) => ({
    student_id: seed.studentId, provider_id: seed.providerId, provider_track_id: seed.trackId, authorized_lessons: 10,
    covered_customer_charge_amount: 3000, covered_insurer_claim_amount: 12000, post_coverage_policy: 'service_default',
    valid_from: '2026-01-01', expires_at: '2026-06-30', status: 'active', ...overrides,
  });

  before(async () => {
    const email = `money-once-${RUN_ID}@test.local`;
    const password = crypto.randomBytes(12).toString('hex');
    const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw new Error(`create user failed: ${error.message}`);
    seed.userId = created.user.id;
    cleanup.userIds.push(seed.userId);
    const org = await insertRow('organizations', { name: `money-once ${RUN_ID}`, slug: `money-once-${RUN_ID}`, created_by: seed.userId });
    seed.orgId = org.id;
    cleanup.orgIds.push(org.id);
    const scoped = (table, row) => insertRow(table, { org_id: org.id, ...row });
    await scoped('org_memberships', { user_id: seed.userId, role: 'admin' });
    const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
    if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
    seed.token = session.session.access_token;

    seed.employeeId = (await scoped('Employees', { first_name: 'עובד', last_name: 'בדיקה', employee_id: `mo-${RUN_ID}` })).id;
    seed.serviceId = (await scoped('Services', { name: `רכיבה ${RUN_ID}`, duration_minutes: 45 })).id;
    const profile = await scoped('client_profiles', { first_name: 'תלמיד', last_name: RUN_ID });
    seed.profileId = profile.id;
    seed.studentId = (await scoped('students', { client_profile_id: profile.id })).id;
    seed.providerId = (await scoped('hmo_providers', { name: `קופה ${RUN_ID}` })).id;
    seed.trackId = (await scoped('hmo_provider_tracks', { provider_id: seed.providerId, service_id: seed.serviceId, name: 'מסלול' })).id;
    await scoped('hmo_track_price_history', { track_id: seed.trackId, effective_date: '2000-01-01', customer_charge_amount: 3000, insurer_claim_amount: 12000 });
    const lesson = await scoped('lesson_instances', {
      datetime_start: '2026-02-10T10:00:00+02:00', duration_minutes: 45, instructor_employee_id: seed.employeeId,
      service_id: seed.serviceId, status: 'scheduled', created_source: 'one_time',
    });
    seed.participantId = (await scoped('lesson_participants', {
      lesson_instance_id: lesson.id, client_profile_id: profile.id, student_id: seed.studentId, participant_status: 'attended',
    })).id;
  });

  it('a bonus sent twice with one key is one bonus; the same bonus with another key is a second one', async () => {
    const bonus = { employee_id: seed.employeeId, correction_type: 'bonus', amount: 50000, effective_date: '2026-11-01' };
    const answers = await Promise.all([1, 2, 3].map(() => call(adjustmentsHandler, 'POST', { ...bonus, idempotency_key: 'bonus-1' })));
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 200, 201]);
    assert.equal(new Set(answers.map((answer) => answer.body.id)).size, 1);
    assert.equal((await call(adjustmentsHandler, 'POST', { ...bonus, idempotency_key: 'bonus-2' })).status, 201);
    assert.equal((await rowsOf('finance_corrections', seed.orgId)).length, 2);
  });

  it('a bonus that lowers the pay and a deduction that raises it are refused', async () => {
    for (const [correction_type, amount] of [['bonus', -50000], ['deduction', 50000]]) {
      const refused = await call(adjustmentsHandler, 'POST', { employee_id: seed.employeeId, correction_type, amount, effective_date: '2026-11-01' });
      assert.deepEqual([refused.status, refused.body.code], [400, 'correction_sign_mismatch'], correction_type);
    }
    assert.equal((await rowsOf('finance_corrections', seed.orgId)).length, 2, 'nothing was saved');
  });

  it('the first two payments of a client, sent together, are both saved in one account', async () => {
    const profile = await insertRow('client_profiles', { org_id: seed.orgId, first_name: 'לקוח', last_name: 'ראשון' });
    const pay = (amount) => call(billingHandler, 'POST', {
      action: 'append_manual_credit', account_type: 'client_profile', account_ref_id: profile.id, amount, source_type: 'manual_payment',
      effective_at: '2026-11-02', idempotency_key: `first-${amount}`,
    });
    const answers = await Promise.all([1000, 2000, 3000, 4000].map(pay));
    assert.deepEqual(answers.map((answer) => answer.status), [201, 201, 201, 201], JSON.stringify(answers));
    const accounts = await rowsOf('ledger_accounts', seed.orgId, 'id, client_profile_id');
    assert.equal(accounts.filter((row) => row.client_profile_id === profile.id).length, 1);
    const { data, error } = await admin.from('ledger_transactions').delete().eq('org_id', seed.orgId).eq('client_profile_id', profile.id).select('amount');
    assert.ifError(error);
    assert.equal(data.reduce((total, row) => total + row.amount, 0), 10000);
  });

  it('a key written inside the metadata does not take the place of a later entry with that key', async () => {
    const profile = await insertRow('client_profiles', { org_id: seed.orgId, first_name: 'לקוח', last_name: 'מפתח' });
    const pay = (amount, extra) => call(billingHandler, 'POST', {
      action: 'append_manual_credit', account_type: 'client_profile', account_ref_id: profile.id, amount, source_type: 'manual_payment',
      effective_at: '2026-11-02', ...extra,
    });
    const bonus = (amount, extra) => call(adjustmentsHandler, 'POST', {
      employee_id: seed.employeeId, correction_type: 'bonus', amount, effective_date: '2026-11-01', ...extra,
    });
    for (const save of [pay, bonus]) {
      const first = await save(1, { metadata: { idempotency_key: 'later' } });
      const real = await save(5000, { idempotency_key: 'later' });
      assert.deepEqual([first.status, real.status], [201, 201], JSON.stringify([first, real]));
    }
    const paid = await admin.from('ledger_transactions').delete().eq('org_id', seed.orgId).eq('client_profile_id', profile.id).select('amount');
    const bonuses = await admin.from('finance_corrections').delete().eq('org_id', seed.orgId).in('amount', [1, 5000]).select('amount');
    for (const { data, error } of [paid, bonuses]) {
      assert.ifError(error);
      assert.deepEqual(data.map((row) => row.amount).sort((a, b) => a - b), [1, 5000]);
    }
  });

  it('a leave balance change sent twice with one key is one change', async () => {
    const change = {
      entity_type: 'balance_event', employee_id: seed.employeeId, event_type: 'adjustment', quantity_days: 2,
      effective_date: '2026-11-01', reason: 'previous_system', idempotency_key: 'balance-1',
    };
    const answers = await Promise.all([1, 2].map(() => call(leaveHandler, 'POST', change)));
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 201], JSON.stringify(answers));
    const rows = await rowsOf('employee_leave_balance_events', seed.orgId, 'quantity_days, metadata');
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].metadata, { reason: 'previous_system', idempotency_key: 'balance-1' });
  });

  it('one leave and one rate sent twice together are saved once, and the other answer is a refusal', async () => {
    const twice = (handler, body) => Promise.all([1, 2].map(() => call(handler, 'POST', body)));
    const leave = await twice(leaveHandler, { entity_type: 'leave_entry', employee_id: seed.employeeId, leave_type: 'unpaid', start_date: '2024-02-05', end_date: '2024-02-06' });
    assert.deepEqual(leave.map((answer) => answer.status).sort(), [201, 409], JSON.stringify(leave.map((answer) => answer.body)));
    assert.equal(leave.find((answer) => answer.status === 409).body.message, 'leave_conflicts_with_existing_leave');
    const rate = await twice(ratesHandler, { employee_id: seed.employeeId, pay_basis: 'lesson_hourly', service_id: seed.serviceId, rate: 77, effective_date: '2024-02-05' });
    assert.deepEqual(rate.map((answer) => answer.status).sort(), [200, 409], JSON.stringify(rate.map((answer) => answer.body)));
    assert.equal(rate.find((answer) => answer.status === 409).body.existing_rate.rate, 77);
  });

  it('a payment cancelled twice together has one reversal', async () => {
    const account = await insertRow('ledger_accounts', { org_id: seed.orgId, account_type: 'client_profile', client_profile_id: seed.profileId });
    const payment = await insertRow('ledger_transactions', {
      org_id: seed.orgId, ledger_account_id: account.id, client_profile_id: seed.profileId, direction: 'CREDIT', amount: 9000,
      source_type: 'manual_payment', effective_at: '2026-11-02T10:00:00Z',
    });
    const reverse = () => new BillingLedgerService({ tenantClient: admin, orgId: seed.orgId })
      .reverseTransaction({ transactionId: payment.id, actorUserId: seed.userId, reasonCode: 'manual_reversal' });
    await Promise.all([reverse(), reverse(), reverse()]);
    const rows = await rowsOf('ledger_transactions', seed.orgId, 'id, reverses_transaction_id');
    assert.equal(rows.filter((row) => row.reverses_transaction_id === payment.id).length, 1);
  });

  it('two overlapping active authorizations sent together: one is saved, the other gets a clear refusal', async () => {
    const answers = await Promise.all([
      call(authorizationsHandler, 'POST', authorization()),
      call(authorizationsHandler, 'POST', authorization({ valid_from: '2026-06-30', expires_at: null })),
    ]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409], JSON.stringify(answers));
    assert.equal(answers.find((answer) => answer.status === 409).body.message, 'authorization_overlap_conflict');
    // The day after the end is free, and an ended authorization does not stop a new one.
    const { error } = await admin.from('hmo_authorizations').delete().eq('org_id', seed.orgId);
    assert.ifError(error);
    const first = await call(authorizationsHandler, 'POST', authorization());
    seed.authorizationId = first.body.authorization.id;
    assert.equal((await call(authorizationsHandler, 'POST', authorization({ valid_from: '2026-07-01', expires_at: null }))).status, 201);
  });

  it('an authorization with a submitted lesson is not cancelled, and can be completed with its end date', async () => {
    seed.submission = await insertRow('insurance_submissions', {
      org_id: seed.orgId, lesson_participant_id: seed.participantId, hmo_authorization_id: seed.authorizationId, created_by: seed.userId,
    });
    for (const [method, body] of [['DELETE', { id: seed.authorizationId }], ['PUT', authorization({ id: seed.authorizationId, status: 'cancelled' })]]) {
      const refused = await call(authorizationsHandler, method, body);
      assert.deepEqual([refused.status, refused.body.message], [409, 'authorization_has_submissions']);
    }
    // An edit that leaves a submitted lesson out would take back an amount the fund was billed for.
    const lesson = await insertRow('lesson_instances', {
      org_id: seed.orgId, datetime_start: '2026-02-17T10:00:00+02:00', duration_minutes: 45, instructor_employee_id: seed.employeeId,
      service_id: seed.serviceId, status: 'completed', created_source: 'one_time',
    });
    const second = await insertRow('lesson_participants', {
      org_id: seed.orgId, lesson_instance_id: lesson.id, client_profile_id: seed.profileId, student_id: seed.studentId, participant_status: 'attended',
    });
    const submission = await insertRow('insurance_submissions', {
      org_id: seed.orgId, lesson_participant_id: second.id, hmo_authorization_id: seed.authorizationId, created_by: seed.userId,
    });
    for (const change of [{ authorized_lessons: 1 }, { valid_from: '2026-02-11' }, { expires_at: '2026-02-16' }]) {
      const refused = await call(authorizationsHandler, 'PUT', authorization({ id: seed.authorizationId, ...change }));
      assert.deepEqual([refused.status, refused.body.message], [409, 'submitted_lessons_outside_authorization'], JSON.stringify(change));
    }
    const enough = await call(authorizationsHandler, 'PUT', authorization({ id: seed.authorizationId, authorized_lessons: 2 }));
    assert.equal(enough.status, 200, JSON.stringify(enough.body));
    const preview = async (status) => call(markHandler, 'POST', {
      action: 'preview-participant-status-change', instance_id: lesson.id, participant_id: second.id, target_participant_status: status,
    });
    const absent = await preview('no_show');
    assert.equal(absent.status, 200, JSON.stringify(absent.body));
    const warning = absent.body.impacts.find((impact) => impact.type === 'submitted_to_fund');
    assert.ok(warning.message.includes(`קופה ${RUN_ID}`), 'the office is told before saving');
    assert.ifError((await admin.from('insurance_submissions').update({ voided_at: new Date().toISOString(), voided_by: seed.userId }).eq('id', submission.id)).error);
    assert.ok(!(await preview('no_show')).body.impacts.some((impact) => impact.type === 'submitted_to_fund'));
    const open = await call(authorizationsHandler, 'PUT', authorization({ id: seed.authorizationId, status: 'completed', expires_at: null }));
    assert.deepEqual([open.status, open.body.message], [400, 'ended_authorization_needs_past_end_date']);
    const completed = await call(authorizationsHandler, 'PUT', authorization({ id: seed.authorizationId, status: 'completed' }));
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
  });

  it('a rejected line can be submitted again on the completed authorization, not on a cancelled one', async () => {
    const { error } = await admin.from('insurance_submissions')
      .update({ rejected_at: new Date().toISOString(), rejected_by: seed.userId, rejection_reason: 'חסר מסמך', client_charge: 'copay' }).eq('id', seed.submission.id);
    assert.ifError(error);
    const resubmit = async () => {
      const { data, error: rpcError } = await admin.rpc('resubmit_insurance_submission', {
        p_org_id: seed.orgId, p_submission_id: seed.submission.id, p_authorization_id: seed.authorizationId, p_actor_user_id: seed.userId,
      });
      assert.ifError(rpcError);
      return data.outcome;
    };
    const setStatus = async (status) => assert.ifError((await admin.from('hmo_authorizations').update({ status }).eq('id', seed.authorizationId)).error);
    await setStatus('cancelled');
    assert.equal(await resubmit(), 'authorization_inactive');
    await setStatus('completed');
    assert.equal(await resubmit(), 'resubmitted');
  });

  it('a fund payment is recorded once per bank reference, until it is cancelled', async () => {
    const payment = (key) => call(billingHandler, 'POST', {
      action: 'record_hmo_payment', hmo_provider_id: seed.providerId, service_month: '2026-02', amount: 45000,
      effective_at: '2026-03-10', external_reference: `KL-${RUN_ID}`, idempotency_key: `${key}-${RUN_ID}`,
    });
    const first = await payment('fund-a');
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal((await payment('fund-a')).status, 200, 'the same request again is the same payment');
    const again = await payment('fund-b');
    assert.deepEqual([again.status, again.body.message], [409, 'duplicate_payment_reference']);
    assert.equal((await call(billingHandler, 'POST', { action: 'reverse_transaction', transaction_id: first.body.transactionId })).status, 201);
    assert.equal((await payment('fund-c')).status, 201, 'a cancelled payment can be recorded again');
  });

  it('the audit log says who changed money, for whom, and the amounts before and after; a repeat adds nothing', async () => {
    const employee = await insertRow('Employees', { org_id: seed.orgId, first_name: 'שירה', last_name: 'יומן', employee_id: `ma-${RUN_ID}` });
    const payment = {
      action: 'append_manual_credit', account_type: 'client_profile', account_ref_id: seed.profileId, amount: 90000,
      source_type: 'manual_payment', effective_at: '2026-02-01', notes: 'ביט מאמא', idempotency_key: `audit-${RUN_ID}`,
    };
    const paid = await call(billingHandler, 'POST', payment);
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    assert.equal((await call(billingHandler, 'POST', payment)).status, 200);
    const cancel = { action: 'reverse_transaction', transaction_id: paid.body.transactionId };
    assert.equal((await call(billingHandler, 'POST', cancel)).status, 201);
    await call(billingHandler, 'POST', cancel);

    const rate = { employee_id: employee.id, pay_basis: 'lesson_hourly', service_id: seed.serviceId, rate: 14000, effective_date: '2026-02-01' };
    assert.equal((await call(ratesHandler, 'POST', rate)).status, 200);
    assert.equal((await call(ratesHandler, 'POST', { ...rate, rate: 14500, replace_existing: true })).status, 200);
    assert.equal((await call(ratesHandler, 'POST', { ...rate, rate: 15000, effective_date: '2026-03-01' })).status, 200);

    const hours = { employee_id: employee.id, attendance_date: '2026-02-03', status: 'present', other_minutes: 480 };
    const tooMany = await call(attendanceHandler, 'POST', { ...hours, other_minutes: 4800 });
    assert.equal(tooMany.status, 400);
    assert.match(JSON.stringify(tooMany.body), /invalid_other_minutes/);
    const saved = await call(attendanceHandler, 'POST', hours);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await call(attendanceHandler, 'DELETE', { id: saved.body.id })).status, 200);

    const log = await call(auditLogHandler, 'GET', {});
    assert.equal(log.status, 200, JSON.stringify(log.body));
    const money = log.body.logs.filter((entry) => entry.action_type.startsWith('money.')
      && [employee.id, seed.profileId].includes(entry.resource_id)).reverse();
    assert.deepEqual(money.map((entry) => entry.action_type), [
      'money.payment_recorded', 'money.transaction_cancelled', 'money.rate_saved', 'money.rate_saved', 'money.rate_saved',
      'money.office_hours_saved', 'money.office_hours_removed',
    ]);
    assert.ok(money.every((entry) => entry.action_category === 'finance'));
    assert.equal(money[0].details.amount, 90000);
    assert.equal(money[1].details.amount, 90000);
    assert.equal(money[1].subject_name, `תלמיד ${RUN_ID}`);
    assert.equal(money[3].details.rate_before, 14000);
    assert.equal(money[3].details.rate_after, 14500);
    assert.equal(money[3].subject_name, 'שירה יומן');
    assert.equal(money[2].details.rate_before, undefined, 'the first rate has none before it');
    assert.deepEqual([money[4].details.rate_before, money[4].details.rate_after], [14500, 15000], 'a new version names the rate it follows');
    assert.ok(log.body.names[seed.serviceId], 'the service in the details has a name');
    assert.equal(money[6].details.other_minutes, 480);
    assert.ok(!JSON.stringify(money).includes('ביט מאמא'), 'the note stays out of the log');
  });

  it('an employee who left is still in the pay of the months they worked, with a salary up to the last day', async () => {
    const employee = await insertRow('Employees', { org_id: seed.orgId, employee_id: `L-${RUN_ID}`, first_name: 'עוזב', employee_type: 'office', is_active: true, working_days: [0, 1, 2, 3, 4] });
    assert.equal((await call(ratesHandler, 'POST', { employee_id: employee.id, pay_basis: 'monthly_salary', rate: 2000000, effective_date: '2026-01-01' })).status, 200);
    const disabled = await call(instructorsHandler, 'DELETE', { id: employee.id });
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.match(disabled.body.end_date, /^\d{4}-\d{2}-\d{2}$/, 'the day it was disabled is the last day of work');

    // The office corrects the last day: 12.2.2026. February 2026 has 20 working days, 10 of them up to it.
    const update = { instructor_id: employee.id, start_date: '2026-01-01', end_date: '2026-02-12' };
    assert.equal((await call(instructorsHandler, 'PUT', { ...update, end_date: '2025-12-31' })).status, 400);
    assert.equal((await call(instructorsHandler, 'PUT', update)).status, 200);
    const payOf = async (month, last) => {
      const answer = await call(payrollHandler, 'GET', {}, { start_date: `${month}-01`, end_date: `${month}-${last}` });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.employees.find((row) => row.employee_id === employee.id);
    };
    assert.equal((await payOf('2026-01', '31')).total_amount, 2000000);
    const february = await payOf('2026-02', '28');
    assert.equal(february.total_amount, 1000000);
    assert.equal(february.is_active, false);
    assert.equal(await payOf('2026-03', '31'), undefined, 'a month with nothing of theirs does not list them');

    const enabled = await call(instructorsHandler, 'PUT', { instructor_id: employee.id, is_active: true });
    assert.equal(enabled.body.end_date, null);
  });

});
