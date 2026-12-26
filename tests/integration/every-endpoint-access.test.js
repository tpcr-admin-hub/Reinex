/* eslint-env node */
/**
 * Every HTTP endpoint in api/, read from its function.json, is called with a farm's ids by someone from
 * another farm, by a member the farm removed, by an invalid sign-in and by an instructor who does not
 * teach the client. The first three get no answer about the farm, and none of them ever gets the details
 * of the client. The same calls by the farm's admin do show them, which proves the calls are real.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, it } from 'node:test';

import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, insertRows, seedMember, seedOrg } from './students-fixture.js';

/** Answer without a role in the org: nothing in them is about it. */
const OPEN = new Set(['announcement', 'config', 'health', 'health-ready', 'me', 'permissions-registry', 'user-context', 'users-me']);
const DETAILS = /SECRETNAME|0599999991|SECRETPARENT|SECRETNOTE|SECRETWORKER|7771[12]/g;
const ACTIONS = ['list', 'verify', 'send', 'search', 'pending', 'context'];

const endpoints = fs.readdirSync('api')
  .filter((name) => fs.existsSync(`api/${name}/function.json`))
  .flatMap((name) => {
    const trigger = JSON.parse(fs.readFileSync(`api/${name}/function.json`, 'utf8')).bindings.find((binding) => binding.type === 'httpTrigger');
    return trigger ? [{ name, route: trigger.route || name, methods: trigger.methods.map((method) => method.toUpperCase()) }] : [];
  });

let farm;
let ids;
let callers;
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  farm = await seedOrg('access');
  const other = await seedOrg('access-other');
  const instructor = await seedMember(farm, 'member', 'access-instructor');
  const removed = await seedMember(farm, 'admin', 'access-removed');
  await admin.from('org_memberships').update({ is_active: false }).eq('org_id', farm.orgId).eq('user_id', removed.userId);
  callers = { instructor, removed, outsider: { ...other, orgId: farm.orgId }, 'invalid sign-in': { token: 'invalid', orgId: farm.orgId } };

  const add = async (table, row) => (await insertRows(table, [{ org_id: farm.orgId, ...row }]))[0].id;
  await add('Employees', { first_name: 'מדריכה', last_name: 'לוי', employee_id: 'ac-1', user_id: instructor.userId });
  const employee = await add('Employees', { first_name: 'מדריך', last_name: 'כהן', employee_id: 'SECRETWORKER' });
  const service = await add('Services', { name: 'רכיבה', duration_minutes: 45 });
  await add('service_price_history', { service_id: service, effective_date: '2000-01-01', amount: 77711 });
  await add('RateHistory', { employee_id: employee, service_id: service, pay_basis: 'lesson_flat', rate: 77712, effective_date: '2000-01-01' });
  const client = await add('client_profiles', { first_name: 'SECRETNAME', last_name: 'כהן', phone: '0599999991', identity_number: '10013' });
  const student = await add('students', { client_profile_id: client });
  const guardian = await add('guardians', { first_name: 'SECRETPARENT', last_name: 'כהן', phone: '0599999991' });
  await add('client_guardians', { client_profile_id: client, guardian_id: guardian, relationship: 'mother' });
  const lesson = await add('lesson_instances', { datetime_start: '2026-12-20T09:00:00Z', duration_minutes: 45, instructor_employee_id: employee, service_id: service, status: 'scheduled', created_source: 'one_time' });
  const participant = await add('lesson_participants', { lesson_instance_id: lesson, client_profile_id: client, student_id: student, participant_status: 'scheduled' });
  const entry = await add('waiting_list_entries', { client_profile_id: client, desired_service_id: service, preferred_days: [1], status: 'new', notes: 'SECRETNOTE' });
  ids = { employee, service, client, student, guardian, lesson, participant, entry };
});

/** The names the endpoints use for these ids, in one request. */
function request() {
  return {
    student_id: ids.student, client_profile_id: ids.client, employee_id: ids.employee, instructor_id: ids.employee, instructor_employee_id: ids.employee,
    service_id: ids.service, lesson_instance_id: ids.lesson, instance_id: ids.lesson, participant_id: ids.participant, lesson_participant_id: ids.participant,
    guardian_id: ids.guardian, entry_id: ids.entry, waiting_list_entry_id: ids.entry, entity_type: 'student', entity_id: ids.student,
    account_type: 'client_profile', account_ref_id: ids.client, date: '2026-12-20', start_date: '2026-12-20', end_date: '2026-12-20',
    start: '2026-12-20', end: '2026-12-20', month: '2026-12', month_key: '2026-12', year: '2026', query: 'SECRET', q: 'SECRET', search: 'SECRET',
  };
}

function paramsOf(route) {
  const name = route.match(/\{\*?(\w+)\??\}/)?.[1];
  if (!name) return [{}];
  const id = {
    clientProfileId: ids.client, studentId: ids.student, lessonInstanceId: ids.lesson, entryId: ids.entry, serviceId: ids.service, id: ids.guardian,
  }[name] || ids.student;
  return [{}, ...[id, ...(['action', 'restOfPath'].includes(name) ? ACTIONS : [])].map((value) => ({ [name]: value }))];
}

/** What this caller got: [{ name, at, status, details }]. The calls do not depend on each other. */
async function answersTo(as, onlyMethod = null) {
  const calls = endpoints.flatMap(({ name, route, methods }) => methods
    .filter((method) => !onlyMethod || method === onlyMethod)
    .flatMap((method) => paramsOf(route).flatMap((params) => (
      (method === 'GET' ? [{}, request()] : [{}]).map((query) => ({ name, method, params, query }))
    ))));
  const answers = [];
  const next = async () => {
    for (let one = calls.shift(); one; one = calls.shift()) {
      const { name, method, params, query } = one;
      const { default: handler } = await import(`../../api/${name}/index.js`);
      const body = method === 'GET' ? undefined : { ...request(), id: Object.values(params)[0] || ids.student };
      const answer = await call(handler, as, method, { params, query, body });
      answers.push({ name, at: `${method} ${name} ${Object.values(params)}`, status: answer.status, details: JSON.stringify(answer.body ?? '').match(DETAILS) || [] });
    }
  };
  await Promise.all(Array.from({ length: 12 }, next));
  return answers;
}

for (const who of ['outsider', 'removed', 'invalid sign-in']) {
  it(`${who}: no endpoint answers about the farm`, async () => {
    const answered = (await answersTo(callers[who])).filter(({ name, status, details }) => details.length > 0 || (status < 300 && !OPEN.has(name)));
    assert.deepEqual(answered, []);
  });
}

it('instructor: no endpoint shows a client they do not teach, a colleague\'s number or money', async () => {
  assert.deepEqual((await answersTo(callers.instructor)).filter(({ details }) => details.length > 0), []);
});

it('admin: the same calls do show them', async () => {
  const shown = new Set((await answersTo(farm, 'GET')).filter(({ details }) => details.length > 0).map(({ name }) => name));
  for (const name of ['calendar', 'client-profiles', 'employee-rates', 'guardians', 'instructors', 'services', 'students-list', 'students-search', 'waiting-list']) {
    assert.ok(shown.has(name), `${name} shows nothing to the admin either`);
  }
});
