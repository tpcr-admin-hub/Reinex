/* eslint-env node */
/**
 * A typed date that is not a day of this century never reaches a record: a year typed as "26" is the
 * year 0026, and a payment or a lesson saved there is in a month no screen opens. Every endpoint that
 * saves a typed date refuses it, and nothing is written.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import billing from '../../api/billing/index.js';
import breakTemplates from '../../api/instructor-break-templates/index.js';
import breaks from '../../api/instructor-breaks/index.js';
import calendar from '../../api/calendar/index.js';
import conflicts from '../../api/calendar-conflicts/index.js';
import attendance from '../../api/employee-attendance/index.js';
import leave from '../../api/employee-leave/index.js';
import rates from '../../api/employee-rates/index.js';
import authorizations from '../../api/hmo-authorizations/index.js';
import instructors from '../../api/instructors/index.js';
import lessonInstances from '../../api/lesson-instances/index.js';
import templates from '../../api/lesson-templates/index.js';
import adjustments from '../../api/payroll-adjustments/index.js';
import services from '../../api/services/index.js';
import students from '../../api/students-list/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

let org;
const ids = {};
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('record-dates');
  const seed = async (table, row) => (await insertRows(table, [{ org_id: org.orgId, ...row }]))[0].id;
  ids.employee = await seed('Employees', { first_name: 'מדריך', last_name: 'בדיקה', employee_id: 'record-dates' });
  ids.service = await seed('Services', { name: 'רכיבה', duration_minutes: 45 });
  ids.client = await seed('client_profiles', { first_name: 'תלמיד', last_name: 'בדיקה' });
  ids.student = await seed('students', { client_profile_id: ids.client });
  ids.provider = await seed('hmo_providers', { name: 'קופה' });
  ids.track = await seed('hmo_provider_tracks', { provider_id: ids.provider, service_id: ids.service, name: 'מסלול' });
  ids.lesson = await seed('lesson_instances', {
    datetime_start: '2027-01-05T08:00:00Z', duration_minutes: 45, instructor_employee_id: ids.employee, service_id: ids.service, status: 'scheduled', created_source: 'one_time',
  });
});

/** Each request that saves a typed date, with `date` in it. */
const requests = (date) => {
  const lesson = { datetime_start: `${date}T10:00:00Z`, duration_minutes: 45, instructor_employee_id: ids.employee, service_id: ids.service, student_ids: [ids.student] };
  const template = { student_id: ids.student, instructor_employee_id: ids.employee, service_id: ids.service, day_of_week: 'sunday', time_of_day: '10:00' };
  const authorization = { student_id: ids.student, provider_id: ids.provider, provider_track_id: ids.track, authorized_lessons: 10, status: 'active', covered_customer_charge_amount: 0, covered_insurer_claim_amount: 100 };
  const breakTemplate = { instructor_employee_id: ids.employee, day_of_week: 'sunday', time_of_day: '12:00', duration_minutes: 30 };
  return {
    'a payment': [billing, 'POST', { action: 'append_manual_credit', account_type: 'client_profile', account_ref_id: ids.client, amount: 100, source_type: 'manual_payment', effective_at: date }],
    'a manual adjustment': [billing, 'POST', { action: 'append_manual_debit', account_type: 'client_profile', account_ref_id: ids.client, amount: 100, source_type: 'manual_adjustment', notes: 'א', effective_at: date }],
    'a payment of a fund': [billing, 'POST', { action: 'record_hmo_payment', hmo_provider_id: ids.provider, service_month: '2026-11', amount: 100, effective_at: date }],
    'a pay correction': [adjustments, 'POST', { employee_id: ids.employee, correction_type: 'bonus', amount: 100, effective_date: date }],
    'a rate': [rates, 'POST', { employee_id: ids.employee, service_id: ids.service, pay_basis: 'lesson_hourly', rate: 100, effective_date: date }],
    'hours of work': [attendance, 'POST', { employee_id: ids.employee, attendance_date: date, status: 'present', other_minutes: 60 }],
    'a leave': [leave, 'POST', { entity_type: 'leave_entry', employee_id: ids.employee, leave_type: 'unpaid', start_date: date, end_date: date }],
    'a leave balance change': [leave, 'POST', { entity_type: 'balance_event', employee_id: ids.employee, event_type: 'adjustment', quantity_days: 1, reason: 'previous_system', effective_date: date }],
    'a price of a service': [services, 'PUT', { id: ids.service, default_customer_charge_amount: 100, price_effective_date: date }],
    'an authorization from': [authorizations, 'POST', { ...authorization, valid_from: date }],
    'an authorization until': [authorizations, 'POST', { ...authorization, valid_from: '2026-01-01', expires_at: date }],
    'a lesson': [lessonInstances, 'POST', lesson],
    'a lesson from the calendar': [calendar, 'POST', lesson],
    'the check before a lesson': [conflicts, 'POST', lesson],
    'a moved lesson': [calendar, 'PUT', { id: ids.lesson, datetime_start: `${date}T10:00:00Z` }],
    'a weekly place from': [templates, 'POST', { ...template, valid_from: date }],
    'a weekly place until': [templates, 'POST', { ...template, valid_from: '2026-01-01', valid_until: date }],
    'a break': [breaks, 'POST', { instructor_employee_id: ids.employee, datetime_start: `${date}T10:00:00Z`, duration_minutes: 30 }],
    'a weekly break': [breakTemplates, 'POST', { ...breakTemplate, valid_from: date }],
    'a suspension': [students, 'PATCH', { student_id: ids.student, is_active: false, effective_date: date }],
    'a first day of work': [instructors, 'PUT', { instructor_id: ids.employee, start_date: date }],
  };
};

it('a year typed as "26" and a day that does not exist are refused with a date error, and nothing is saved', async () => {
  for (const date of ['0026-12-26', '2026-02-31']) {
    for (const [name, [handler, method, body]] of Object.entries(requests(date))) {
      const answer = await call(handler, org, method, { body });
      assert.equal(answer.status, 400, `${name} on ${date}: ${explain(answer)}`);
      assert.match(answer.body.message, /date|valid_from|valid_until/, `${name} on ${date}`);
    }
  }
  for (const table of ['ledger_transactions', 'finance_corrections', 'RateHistory', 'employee_attendance_records', 'employee_leave_entries',
    'employee_leave_balance_events', 'service_price_history', 'hmo_authorizations', 'lesson_templates', 'instructor_breaks', 'instructor_break_templates']) {
    assert.deepEqual(await rowsOf(table, org.orgId, {}, 'id'), [], table);
  }
  const lessons = await rowsOf('lesson_instances', org.orgId, {}, 'datetime_start');
  assert.deepEqual(lessons.map((row) => row.datetime_start.slice(0, 10)), ['2027-01-05']);
});

it('a break another person already deleted is not found, not a server error', async () => {
  const gone = '00000000-0000-4000-8000-000000000001';
  for (const handler of [breaks, breakTemplates]) {
    const answer = await call(handler, org, 'PUT', { body: { id: gone, duration_minutes: 30 } });
    assert.equal(answer.status, 404, explain(answer));
  }
});

it('a service lasts whole minutes, up to a day', async () => {
  for (const minutes of [0, -45, 45.5, 4500, 1e15]) {
    for (const [handler, method, body] of [
      [services, 'POST', { name: 'אורך', duration_minutes: minutes }],
      [services, 'PUT', { id: ids.service, duration_minutes: minutes }],
      [breaks, 'POST', { instructor_employee_id: ids.employee, datetime_start: '2027-01-05T08:00:00Z', duration_minutes: minutes }],
      [breakTemplates, 'POST', { instructor_employee_id: ids.employee, day_of_week: 'sunday', time_of_day: '12:00', valid_from: '2026-01-01', duration_minutes: minutes }],
      [conflicts, 'POST', { datetime_start: '2027-01-05T08:00:00Z', duration_minutes: minutes, instructor_employee_id: ids.employee, student_ids: [ids.student] }],
    ]) {
      const answer = await call(handler, org, method, { body });
      assert.equal(answer.status, 400, `${method} ${minutes}: ${explain(answer)}`);
    }
  }
  const [service] = await rowsOf('Services', org.orgId);
  assert.equal(Number(service.duration_minutes), 45);
});

it('the breaks of a day are those of the local day, also just after midnight', async () => {
  const [night] = await insertRows('instructor_breaks', [{
    org_id: org.orgId, instructor_employee_id: ids.employee, datetime_start: '2027-02-09T22:30:00Z', duration_minutes: 30, break_type: 'break',
  }]);
  const read = (day) => call(breaks, org, 'GET', { query: { start_date: day, end_date: day } });
  const [before, own] = [await read('2027-02-09'), await read('2027-02-10')];
  assert.deepEqual([before.body, own.body.map((row) => row.id)], [[], [night.id]], explain(own));
  assert.equal((await read('2027-02-31')).status, 400);
});
