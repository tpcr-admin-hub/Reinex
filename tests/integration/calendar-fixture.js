/* eslint-env node */
/**
 * What the calendar integration tests share: a new org with an office user, students, templates, and
 * calls to the handlers in this process. Every org and user goes into `cleanup`; the test file
 * removes them in an `after` hook (cleanup-test-orgs.js). Refuses a Supabase URL that is not on this
 * machine.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { createClient } from '@supabase/supabase-js';

import { createActorClient } from '../../api/_shared/history-actor.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('This test seeds data; it runs only against a local Supabase stack.');
  process.exit(1);
}

// Seeding is the system's change: history_log needs an actor (api/_shared/history-actor.js).
export const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });

export const cleanup = { orgIds: [], userIds: [] };

const ALL_DAY = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
  .map((day) => ({ day, start: '06:00', end: '22:00' }));

export async function insertRows(table, rows) {
  const inserted = [];
  for (let from = 0; from < rows.length; from += 500) {
    const { data, error } = await admin.from(table).insert(rows.slice(from, from + 500)).select('*');
    if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
    inserted.push(...data);
  }
  return inserted;
}

/** Every row of an org's table, by pages. */
export async function readRows(table, orgId, columns = '*') {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(table).select(columns).eq('org_id', orgId).order('id').range(from, from + 999);
    if (error) throw new Error(`read ${table} failed: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

export async function seedMember(orgId, label, role) {
  const email = `cal-${label}-${crypto.randomBytes(4).toString('hex')}@test.local`;
  const password = crypto.randomBytes(12).toString('hex');
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`create user failed: ${error.message}`);
  cleanup.userIds.push(created.user.id);
  if (orgId) await insertRows('org_memberships', [{ org_id: orgId, user_id: created.user.id, role }]);
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
  return { userId: created.user.id, token: session.session.access_token };
}

/** An org with an admin, one 45 minute service and `instructors` employees who may teach it all day. */
export async function seedOrg(label, { instructors = 1 } = {}) {
  const [org] = await insertRows('organizations', [{ name: `cal ${label} ${RUN_ID}`, slug: `cal-${label}-${RUN_ID}` }]);
  cleanup.orgIds.push(org.id);
  const member = await seedMember(org.id, label, 'admin');
  const [service] = await insertRows('Services', [{ org_id: org.id, name: `רכיבה ${label}`, duration_minutes: 45 }]);
  await insertRows('service_price_history', [{ org_id: org.id, service_id: service.id, effective_date: '2000-01-01', amount: 15000 }]);
  const employees = await insertRows('Employees', Array.from({ length: instructors }, (_, index) => ({
    org_id: org.id, first_name: 'מדריך', last_name: `${index + 1}`, employee_id: `${label}-${index}-${RUN_ID}`,
  })));
  await insertRows('instructor_service_capabilities', employees.map((employee) => ({
    org_id: org.id, employee_id: employee.id, service_id: service.id, max_students: 10, availability_windows: ALL_DAY,
  })));
  await insertRows('RateHistory', employees.map((employee) => ({
    org_id: org.id, employee_id: employee.id, service_id: service.id, pay_basis: 'lesson_flat', rate: 100, effective_date: '2000-01-01',
  })));
  return {
    orgId: org.id, ...member, serviceId: service.id,
    employeeIds: employees.map((employee) => employee.id), employeeId: employees[0].id,
  };
}

export async function seedStudents(org, count, label = 'תלמיד') {
  const profiles = await insertRows('client_profiles', Array.from({ length: count }, (_, index) => ({
    org_id: org.orgId, first_name: label, last_name: `${index + 1}`,
  })));
  const students = await insertRows('students', profiles.map((profile) => ({ org_id: org.orgId, client_profile_id: profile.id })));
  return students.map((student) => ({ studentId: student.id, clientProfileId: student.client_profile_id }));
}

/** One template per entry: `{ day, time, students, employeeId }`. */
export async function seedTemplates(org, entries) {
  const templates = await insertRows('lesson_templates', entries.map((entry) => ({
    org_id: org.orgId,
    student_id: null,
    instructor_employee_id: entry.employeeId || org.employeeId,
    service_id: org.serviceId,
    day_of_week: entry.day,
    time_of_day: entry.time,
    duration_minutes: 45,
    valid_from: '2026-01-01',
    is_active: true,
  })));
  await insertRows('lesson_template_participants', entries.flatMap((entry, index) => entry.students.map((student) => ({
    org_id: org.orgId, template_id: templates[index].id, student_id: student.studentId,
  }))));
  return templates;
}

/** Runs a handler as `org`'s user (or `as`) and returns `{ status, body, errors }`. */
export async function call(handler, org, { method = 'POST', body, query = {}, bindingData = {}, as = org } = {}) {
  const errors = [];
  const log = Object.assign(() => {}, {
    error: (message, details) => errors.push(`${message} ${JSON.stringify(details || {})}`),
    warn: () => {},
    info: () => {},
  });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log, res: null, bindingData, invocationId: crypto.randomUUID() };
  await handler(context, {
    method,
    headers: { authorization: `Bearer ${as.token}`, 'x-org-id': org.orgId },
    query: { org_id: org.orgId, ...query },
    params: bindingData,
    ...(body ? { body: { org_id: org.orgId, ...body } } : {}),
  });
  let parsed = context.res?.body;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { /* keep the text */ }
  }
  return { status: context.res?.status ?? 200, body: parsed, errors };
}

export function assertStatus(result, status) {
  assert.equal(result.status, status, `${JSON.stringify(result.body)?.slice(0, 600)} ${result.errors.slice(0, 3).join(' | ')}`);
}
