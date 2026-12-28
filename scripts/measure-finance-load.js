#!/usr/bin/env node
/**
 * Times the finance reads at the size of a whole farm, on a LOCAL Supabase stack only.
 *
 * It seeds an organisation of its own with bulk inserts (500 students, 30 employees, one year, about
 * 25,000 lessons, HMO authorizations and submissions, payments, office hours and leave), times each
 * read, and removes the organisation. The data is the same on every run (no randomness); only the ids
 * differ. A read over the limit (8 seconds: PostgREST's statement timeout) makes the script exit with 1.
 *
 *   node scripts/measure-finance-load.js
 *   node scripts/measure-finance-load.js --compare <folder>
 *       also runs each read with the `api/` of another checkout of this repository, on the same seed,
 *       and fails when the two answers differ. Use it before and after a performance change.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (never printed).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { createActorClient } from '../api/_shared/history-actor.js';
import { addDays, weekdayOfDateKey } from '../api/_shared/local-time.js';
import { cleanupTestOrgs } from '../tests/integration/cleanup-test-orgs.js';

const LIMIT_MS = 8000;
const RUNS = 3;
const STUDENTS = 500;
const EMPLOYEES = 30;
const INSTRUCTORS = 25;
const SERVICES = 5;
const WEEKS = 52;
const FIRST_DAY = '2025-12-28';
const NOW = new Date('2026-12-25T10:00:00+02:00');
const MONTH = '2026-11';
const MONTH_FROM = '2026-11-01';
const MONTH_TO = '2026-11-30';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(2);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('measure-finance-load seeds data; it runs only against a local Supabase stack.');
  process.exit(2);
}

const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const id = () => crypto.randomUUID();
const range = (count, build) => Array.from({ length: count }, (_, index) => build(index));

async function insertRows(table, rows) {
  for (let from = 0; from < rows.length; from += 1000) {
    const { error } = await admin.from(table).insert(rows.slice(from, from + 1000));
    if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  }
}

async function seed(orgId) {
  const row = (fields) => ({ id: id(), org_id: orgId, ...fields });
  const services = range(SERVICES, (i) => row({ name: `שירות ${i + 1}`, duration_minutes: 45 }));
  await insertRows('Services', services);
  await insertRows('service_price_history', services.flatMap((service, i) => [
    row({ service_id: service.id, effective_date: '2000-01-01', amount: 15000 + i * 1000 }),
    row({ service_id: service.id, effective_date: '2026-07-01', amount: 16000 + i * 1000 }),
  ]));

  const employees = range(EMPLOYEES, (i) => row({
    first_name: `עובד ${String(i + 1).padStart(2, '0')}`, last_name: 'מדידה', employee_id: `load-${i + 1}`,
    working_days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
  }));
  await insertRows('Employees', employees);
  const instructors = employees.slice(0, INSTRUCTORS);
  const office = employees.slice(INSTRUCTORS);
  await insertRows('RateHistory', [
    ...instructors.flatMap((employee, i) => services.flatMap((service) => ['2000-01-01', '2026-06-01'].map((effectiveDate, step) => row({
      employee_id: employee.id, service_id: service.id, pay_basis: 'lesson_hourly', rate: 8000 + i * 100 + step * 500, effective_date: effectiveDate,
    })))),
    ...office.map((employee) => row({ employee_id: employee.id, pay_basis: 'attendance_hourly', rate: 5000, effective_date: '2000-01-01' })),
  ]);
  await insertRows('SettingsHistory', employees.map((employee, i) => row({
    employee_id: employee.id, key: 'leave_pay_method', effective_date: '2000-01-01', settings_value: { method: i % 2 ? 'legal' : 'legacy' },
  })));

  const profiles = range(STUDENTS, (i) => row({ first_name: `תלמיד ${i + 1}`, last_name: 'מדידה' }));
  await insertRows('client_profiles', profiles);
  const students = profiles.map((profile) => row({ client_profile_id: profile.id }));
  await insertRows('students', students);

  // Two students in five learn through one of two funds, with an authorization for each half of the year.
  const providers = range(2, (i) => row({ name: `קופה ${i + 1}` }));
  await insertRows('hmo_providers', providers);
  const tracks = providers.map((provider) => row({ provider_id: provider.id, name: 'מסלול', default_post_coverage_policy: 'service_default' }));
  await insertRows('hmo_provider_tracks', tracks);
  await insertRows('hmo_track_price_history', tracks.map((track) => row({
    track_id: track.id, effective_date: '2000-01-01', customer_charge_amount: 3000, insurer_claim_amount: 12000,
  })));
  const serviceOf = (studentIndex) => services[studentIndex % SERVICES];
  const authorizations = [];
  students.forEach((student, i) => {
    if (i % 5 > 1) return;
    const fund = Math.floor(i / 5) % 2;
    for (const [half, from, to] of [[0, FIRST_DAY, '2026-06-30'], [1, '2026-07-01', '2026-12-31']]) {
      authorizations.push(row({
        student_id: student.id, service_id: serviceOf(i).id, provider_id: providers[fund].id, provider_track_id: tracks[fund].id,
        authorized_lessons: half ? 30 : 20, valid_from: from, expires_at: to, status: 'active',
        covered_customer_charge_amount: 3000, covered_insurer_claim_amount: 12000, post_coverage_policy: 'service_default',
      }));
    }
  });
  await insertRows('hmo_authorizations', authorizations);
  const authorizationsByStudent = Map.groupBy(authorizations, (authorization) => authorization.student_id);

  // A weekly lesson for each student. One week in ten a student joins the lesson of the one before.
  const lessons = [];
  const participants = [];
  const submissions = [];
  const heldUntil = NOW.toISOString();
  for (let week = 0; week < WEEKS; week += 1) {
    let lesson = null;
    students.forEach((student, i) => {
      const dateKey = addDays(FIRST_DAY, week * 7 + (i % 5));
      if (!lesson || i % 20 !== 5) {
        lesson = row({
          datetime_start: `${dateKey}T${String(8 + (Math.floor(i / 5) % 10)).padStart(2, '0')}:00:00+02:00`, duration_minutes: 45,
          instructor_employee_id: instructors[Math.floor(i / 20) % INSTRUCTORS].id, service_id: serviceOf(i).id,
          status: 'scheduled', created_source: 'one_time',
        });
        lessons.push(lesson);
      }
      const past = new Date(lesson.datetime_start).toISOString() < heldUntil;
      const absent = (i + week) % 17 === 0;
      const participant = row({
        lesson_instance_id: lesson.id, client_profile_id: profiles[i].id, student_id: student.id,
        participant_status: past ? (absent ? 'no_show' : 'attended') : 'scheduled',
      });
      if (past && absent && week % 3 === 0) {
        Object.assign(participant, { charge_waived_at: lesson.datetime_start, charge_waiver_reason: 'מחלה' });
      } else {
        Object.assign(participant, { charge_waived_at: null, charge_waiver_reason: null });
      }
      participants.push(participant);
      const day = lesson.datetime_start.slice(0, 10);
      const authorization = (authorizationsByStudent.get(student.id) || []).find((item) => (
        item.service_id === lesson.service_id && item.valid_from <= day && day <= item.expires_at));
      const slot = authorization ? (authorization.taken = (authorization.taken || 0) + 1) : 0;
      if (authorization && participant.participant_status === 'attended' && day < MONTH_FROM && slot <= 15) {
        submissions.push(row({ lesson_participant_id: participant.id, hmo_authorization_id: authorization.id, submitted_at: `${addDays(day, 5)}T08:00:00Z` }));
      }
    });
  }
  await insertRows('lesson_instances', lessons);
  await insertRows('lesson_participants', participants);
  await insertRows('insurance_submissions', submissions);

  // One payment a month per client.
  const accounts = profiles.map((profile) => row({ account_type: 'client_profile', client_profile_id: profile.id }));
  await insertRows('ledger_accounts', accounts);
  await insertRows('ledger_transactions', accounts.flatMap((account) => range(11, (month) => {
    const at = `2026-${String(month + 1).padStart(2, '0')}-10T09:00:00Z`;
    return row({
      ledger_account_id: account.id, client_profile_id: account.client_profile_id, direction: 'CREDIT', amount: 60000,
      source_type: 'manual_payment', effective_at: at, created_at: at,
    });
  })));

  // Office hours every working day, and leave in the measured month and before it.
  const days = range(WEEKS * 7, (i) => addDays(FIRST_DAY, i)).filter((day) => weekdayOfDateKey(day) < 5 && day < '2026-12-25');
  await insertRows('employee_attendance_records', office.flatMap((employee) => days.map((day) => row({
    employee_id: employee.id, attendance_date: day, status: 'present', source_type: 'manual', other_minutes: 480,
  }))));
  const entries = [];
  const leaveDays = [];
  employees.forEach((employee, i) => {
    if (i % 3 !== 0) return;
    for (const day of ['2026-04-06', '2026-08-10', '2026-11-16', '2026-11-17']) {
      const entry = row({ employee_id: employee.id, leave_type: 'employee_paid', status: 'approved', duration_mode: 'full_day', start_date: day, end_date: day });
      entries.push(entry);
      leaveDays.push(row({ leave_entry_id: entry.id, employee_id: employee.id, leave_date: day, leave_type: 'employee_paid', pay_fraction: 1, balance_days_delta: -1 }));
    }
  });
  await insertRows('employee_leave_entries', entries);
  await insertRows('employee_leave_days', leaveDays);

  return {
    counts: { lessons: lessons.length, participants: participants.length, submissions: submissions.length },
    orgId, employees, clientProfileId: profiles[0].id, providerId: providers[0].id, authorizations,
    clientByStudent: new Map(students.map((student) => [student.id, student.client_profile_id])),
    employeeOnLeave: employees[0],
  };
}

/** The reads, from the api/ folder of one checkout. */
async function loadReads(root) {
  const load = (file) => import(pathToFileURL(path.join(root, 'api', '_shared', file)).href);
  const [billing, pipeline, pay, finance, coverage] = await Promise.all([
    load('student-billing.js'), load('hmo-pipeline.js'), load('pay-calculation.js'), load('employee-finance.js'), load('calendar-hmo-coverage.js'),
  ]);
  const payroll = async ({ orgId }, employees) => pay.computeEmployeesPay(admin, orgId, {
    employees, startDate: MONTH_FROM, endDate: MONTH_TO, now: NOW, includeDetails: true,
    policies: await finance.loadFinancePolicies(admin, orgId, { asOf: MONTH_TO }),
  });
  return {
    'clients overview': ({ orgId }) => billing.fetchClientsOverview(admin, { orgId, month: MONTH, now: NOW }),
    'one client wallet': ({ orgId, clientProfileId }) => billing.fetchClientWallet(admin, { orgId, clientProfileId, now: NOW }),
    'HMO month': ({ orgId, providerId }) => pipeline.fetchHmoMonth(admin, { orgId, providerId, month: MONTH, now: NOW }),
    'HMO month, submitted': ({ orgId, providerId }) => pipeline.fetchHmoMonth(admin, { orgId, providerId, month: '2026-08', now: NOW }),
    'HMO funds rail': ({ orgId }) => pipeline.fetchHmoFunds(admin, { orgId, month: MONTH, now: NOW }),
    'HMO open months': ({ orgId }) => pipeline.fetchHmoOpenMonthCandidates(admin, { orgId, now: NOW }),
    'authorizations in use': async ({ orgId, authorizations, clientByStudent }) => [...await coverage.loadAuthorizationCommittedLessons(admin, orgId, authorizations, clientByStudent, { now: NOW })],
    'payroll, everyone': (org) => payroll(org, org.employees),
    'payroll, one on leave': (org) => payroll(org, [org.employeeOnLeave]),
  };
}

/** The answer of the last run and the median time, or why the read failed. */
async function time(read, org) {
  const times = [];
  let result = null;
  for (let run = 0; run < RUNS; run += 1) {
    const start = performance.now();
    try {
      result = await read(org);
    } catch (error) {
      return { ms: null, failure: error?.message || String(error) };
    }
    times.push(performance.now() - start);
  }
  // As the browser gets it: JSON, so an undefined field and a missing one are the same.
  return { ms: Math.round(times.sort((a, b) => a - b)[Math.floor(RUNS / 2)]), result: JSON.parse(JSON.stringify(result)) };
}

const describe = ({ ms, failure }) => (ms === null ? `failed (${failure})` : `${String(ms).padStart(6)} ms`);

const compareAt = process.argv.indexOf('--compare');
const otherRoot = compareAt > 0 ? process.argv[compareAt + 1] : null;
if (compareAt > 0 && !otherRoot) {
  console.error('--compare needs a folder');
  process.exit(2);
}

const orgIds = [];
try {
  const orgId = id();
  const { error } = await admin.from('organizations').insert({ id: orgId, name: `finance load ${orgId}`, slug: `finance-load-${orgId}` });
  if (error) throw new Error(`insert into organizations failed: ${error.message}`);
  orgIds.push(orgId);
  const seedStart = performance.now();
  const org = await seed(orgId);
  console.log(`seeded in ${Math.round((performance.now() - seedStart) / 1000)} s:`, JSON.stringify(org.counts));

  const reads = await loadReads(process.cwd());
  const otherReads = otherRoot ? await loadReads(path.resolve(otherRoot)) : null;
  for (const [name, read] of Object.entries(reads)) {
    const other = otherReads ? await time(otherReads[name], org) : null;
    const current = await time(read, org);
    if (current.ms === null || current.ms > LIMIT_MS) process.exitCode = 1;
    let line = `${name.padEnd(24)} ${describe(current)}`;
    if (other) {
      line += `  other: ${describe(other)}`;
      if (other.ms !== null && current.ms !== null) {
        try {
          assert.deepEqual(current.result, other.result);
          line += '  same result';
        } catch {
          line += '  RESULT DIFFERS';
          process.exitCode = 1;
        }
      }
    }
    console.log(line);
  }
} finally {
  const start = performance.now();
  await cleanupTestOrgs({ orgIds });
  console.log(`removed in ${Math.round((performance.now() - start) / 1000)} s`);
}
