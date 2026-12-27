/* eslint-env node */
/**
 * Two farms. The first one sends every create with an id of the second one's row: a client, a student,
 * an instructor, a service, a form, a kupah. No row of the first farm may point to the second.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import billing from '../../api/billing/index.js';
import leave from '../../api/employee-leave/index.js';
import attendance from '../../api/employee-attendance/index.js';
import rates from '../../api/employee-rates/index.js';
import submissions from '../../api/form-submissions/index.js';
import authorizations from '../../api/hmo-authorizations/index.js';
import breakTemplates from '../../api/instructor-break-templates/index.js';
import breaks from '../../api/instructor-breaks/index.js';
import instructors from '../../api/instructors/index.js';
import lessons from '../../api/lesson-instances/index.js';
import templates from '../../api/lesson-templates/index.js';
import adjustments from '../../api/payroll-adjustments/index.js';
import services from '../../api/services/index.js';
import providers from '../../api/settings-medical-providers/index.js';
import students from '../../api/students-list/index.js';
import waiting from '../../api/waiting-list/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

async function farm(label) {
  const org = await seedOrg(label);
  const add = async (table, row) => (await insertRows(table, [{ org_id: org.orgId, ...row }]))[0].id;
  const ids = {
    employee: await add('Employees', { first_name: 'מדריכה', last_name: 'לוי', employee_id: 'co-1', working_days: [0, 1, 2, 3, 4, 5, 6] }),
    service: await add('Services', { name: 'רכיבה', duration_minutes: 45 }),
    client: await add('client_profiles', { first_name: 'דנה', last_name: 'לוי', phone: '0500000000', identity_number: '10011' }),
    provider: await add('hmo_providers', { name: 'קופה' }),
    guardian: await add('guardians', { first_name: 'רות', last_name: 'לוי', phone: '0500000001' }),
    form: await add('forms', {
      name: 'הצהרה', form_usage: 'required_form', is_active: true, published_at: new Date().toISOString(), form_schema: { sections: [] },
      metadata: { published_form_schema: { sections: [] }, published_version: 1 },
    }),
  };
  ids.student = await add('students', { client_profile_id: ids.client });
  ids.track = await add('hmo_provider_tracks', { provider_id: ids.provider, service_id: ids.service, name: 'מסלול' });
  await add('instructor_service_capabilities', {
    employee_id: ids.employee, service_id: ids.service, max_students: 4,
    availability_windows: DAYS.map((day) => ({ day, start: '00:00', end: '23:59' })),
  });
  await add('RateHistory', { employee_id: ids.employee, service_id: ids.service, pay_basis: 'lesson_flat', rate: 100, effective_date: '2000-01-01' });
  await add('service_price_history', { service_id: ids.service, effective_date: '2000-01-01', amount: 15000 });
  return { org, ids };
}

const CASES = {
  hmo_authorizations: [authorizations, (a) => ({ student_id: a.student, provider_id: a.provider, provider_track_id: a.track, authorized_lessons: 10, status: 'active', valid_from: '2026-01-01', covered_customer_charge_amount: 0, covered_insurer_claim_amount: 100 })],
  waiting_list_entries: [waiting, (a) => ({ client_profile_id: a.client, desired_service_id: a.service, preferred_days: [0] })],
  instructor_service_capabilities: [instructors, (a) => ({ first_name: 'חדש', last_name: 'עובד', employee_id: 'co-2', employee_type: 'instructor', service_capabilities: [{ service_id: a.service, max_students: 2 }] })],
  Services: [services, (a) => ({ name: 'עם טופס', duration_minutes: 30, required_forms: [{ form_id: a.form, label: 'הצהרה' }] })],
  instructor_breaks: [breaks, (a) => ({ instructor_employee_id: a.employee, datetime_start: '2027-01-05T10:00:00Z', duration_minutes: 30 })],
  instructor_break_templates: [breakTemplates, (a) => ({ instructor_employee_id: a.employee, day_of_week: 'sunday', time_of_day: '12:00', duration_minutes: 30, valid_from: '2026-01-01' })],
  RateHistory: [rates, (a) => ({ employee_id: a.employee, service_id: a.service, pay_basis: 'lesson_hourly', rate: 100, effective_date: '2026-01-01' })],
  employee_attendance_records: [attendance, (a) => ({ employee_id: a.employee, attendance_date: '2026-12-01', status: 'present', other_minutes: 60 })],
  employee_leave_entries: [leave, (a) => ({ entity_type: 'leave_entry', employee_id: a.employee, leave_type: 'unpaid', start_date: '2026-12-02', end_date: '2026-12-02' })],
  lesson_templates: [templates, (a) => ({ student_id: a.student, instructor_employee_id: a.employee, service_id: a.service, day_of_week: 'sunday', time_of_day: '10:00', valid_from: '2026-01-01', force: true, override_reason: 'בדיקה' })],
  lesson_instances: [lessons, (a) => ({ datetime_start: '2027-01-06T10:00:00Z', duration_minutes: 45, instructor_employee_id: a.employee, service_id: a.service, student_ids: [a.student] })],
  hmo_provider_tracks: [providers, (a) => ({ entity: 'track', provider_id: a.provider, service_id: a.service, name: 'מסלול ב', payment_mode: 'fully_paid_by_hmo', default_customer_charge_amount: 0, default_insurer_claim_amount: 100, default_post_coverage_policy: 'service_default' })],
  client_guardians: [students, (a) => ({ first_name: 'נועם', last_name: 'כהן', identity_number: '10012', phone: '0500000003', guardian_id: a.guardian, guardian_relationship: 'mother' })],
  finance_corrections: [adjustments, (a) => ({ employee_id: a.employee, correction_type: 'bonus', amount: 100, effective_date: '2026-12-01', idempotency_key: 'co' })],
  ledger_transactions: [billing, (a) => ({ action: 'append_manual_credit', account_type: 'client_profile', account_ref_id: a.client, amount: 100, source_type: 'manual_payment', effective_at: '2026-12-01', idempotency_key: 'co' })],
  form_submissions: [submissions, (a) => ({ form_id: a.form, client_profile_id: a.client, delivery_method: 'whatsapp' })],
};

let mine;
let theirs;
after(() => cleanupTestOrgs(cleanup));
before(async () => { [mine, theirs] = [await farm('refs-mine'), await farm('refs-theirs')]; });

describe('an id of another farm is refused', () => {
  for (const [table, [handler, body]] of Object.entries(CASES)) {
    it(table, async () => {
      const send = (ids) => call(handler, mine.org, 'POST', { body: body(ids) });
      const used = new Set();
      body(new Proxy(mine.ids, { get: (ids, key) => { used.add(key); return ids[key]; } }));
      assert.ok(used.size > 0);
      for (const key of used) {
        const answer = await send({ ...mine.ids, [key]: theirs.ids[key] });
        assert.ok(answer.status >= 400 && answer.status < 500, `${key}: ${explain(answer)}`);
        assert.ok(!JSON.stringify(await rowsOf(table, mine.org.orgId)).includes(theirs.ids[key]), `${key} was saved in ${table}`);
      }
      // The same request with the farm's own ids is accepted, so the refusals above are about the id.
      const own = await send(mine.ids);
      assert.ok(own.status < 300, explain(own));
    });
  }
});
