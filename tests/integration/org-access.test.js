/**
 * Who the API lets into an organisation, against a real database (local Supabase stack): the member of
 * another org, a member whose membership is off, a disabled account; what each may still do; and what
 * the endpoints for organisations, invitations and accounts answer.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import auditLog from '../../api/audit-log/index.js';
import directory from '../../api/directory/index.js';
import employeeActivity from '../../api/employee-activity/index.js';
import instructors from '../../api/instructors/index.js';
import instructorsLinkUser from '../../api/instructors-link-user/index.js';
import invitations from '../../api/invitations/index.js';
import me from '../../api/me/index.js';
import orgLogo from '../../api/org-logo/index.js';
import calendarInstructors from '../../api/calendar-instructors/index.js';
import orgMemberships from '../../api/org-memberships/index.js';
import organizations from '../../api/organizations/index.js';
import passwordReset from '../../api/password-reset/index.js';
import userContext from '../../api/user-context/index.js';
import { findAuthUserByEmail } from '../../api/_shared/auth-users.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { ensureMembership } from '../../api/_shared/org-bff.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');
}

const RUN_ID = `org-access-${Date.now()}-${randomBytes(3).toString('hex')}`;
const PASSWORD = `Test-${randomUUID()}`;
const db = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const orgs = {};
const people = {};
const memberships = {};

after(async () => {
  await db.from('email_log').delete().like('to_email', `${RUN_ID}%`);
  await cleanupTestOrgs({
    orgIds: Object.values(orgs).map((org) => org.id),
    userIds: Object.values(people).map((person) => person.id),
  });
});

async function insertRow(table, row) {
  const { data, error } = await db.from(table).insert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

async function createPerson(key) {
  const email = `${RUN_ID}-${key}@test.local`;
  const { data, error } = await db.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error) throw error;
  const browser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const signIn = await browser.auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) throw signIn.error;
  people[key] = { id: data.user.id, email, token: signIn.data.session.access_token };
  const profile = await db.from('profiles').upsert({ id: data.user.id, first_name: key }, { onConflict: 'id' });
  if (profile.error) throw profile.error;
}

async function call(handler, method, { person, org = orgs.own, path = '', body, query = {}, env = {}, headers = {} } = {}) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ...env }, log, res: null, bindingData: { restOfPath: path } };
  await handler(context, {
    method,
    headers: { ...headers, ...(person ? { authorization: `Bearer ${person.token}` } : {}), ...(org ? { 'x-org-id': org.id } : {}) },
    query,
    params: { restOfPath: path },
    body,
  });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}

async function setMembership(key, change) {
  const { error } = await db.from('org_memberships').update(change).eq('id', memberships[key].id);
  if (error) throw error;
}

async function permissionsOf(org) {
  const { data, error } = await db.from('organizations').select('permissions').eq('id', org.id).single();
  if (error) throw error;
  return data.permissions;
}

before(async () => {
  for (const key of ['owner', 'admin', 'formerAdmin', 'member', 'stranger', 'invitee', 'disabled']) {
    await createPerson(key);
  }
  for (const key of ['own', 'other']) {
    orgs[key] = await insertRow('organizations', {
      name: `${RUN_ID} ${key}`, slug: `${RUN_ID}-${key}`, created_by: people.owner.id, permissions: { logo_enabled: true },
    });
  }
  for (const [key, role, isActive] of [
    ['owner', 'owner', true], ['admin', 'admin', true], ['formerAdmin', 'admin', false], ['member', 'member', true], ['disabled', 'admin', true],
  ]) {
    memberships[key] = await insertRow('org_memberships', { org_id: orgs.own.id, user_id: people[key].id, role, is_active: isActive });
  }
  await insertRow('org_memberships', { org_id: orgs.other.id, user_id: people.stranger.id, role: 'admin' });
  const { error } = await db.from('profiles').update({ account_status: 'disabled' }).eq('id', people.disabled.id);
  if (error) throw error;
});

describe('membership', () => {
  it('only an active member with an active account has a role in the org', async () => {
    const roleOf = (key, org = orgs.own) => ensureMembership(db, org.id, people[key].id);
    assert.equal(await roleOf('admin'), 'admin');
    assert.equal(await roleOf('member'), 'member');
    assert.equal(await roleOf('formerAdmin'), null);
    assert.equal(await roleOf('disabled'), null);
    assert.equal(await roleOf('stranger'), null);
    assert.equal(await roleOf('stranger', orgs.other), 'admin');
  });

  it('someone without a role in the org gets 403 from every account and membership endpoint', async () => {
    for (const key of ['formerAdmin', 'disabled', 'stranger']) {
      const person = people[key];
      const calls = {
        directory: await call(directory, 'GET', { person, query: { orgId: orgs.own.id } }),
        rename: await call(orgMemberships, 'PATCH', { person, path: memberships.member.id, body: { role: 'admin' } }),
        remove: await call(orgMemberships, 'DELETE', { person, path: memberships.member.id }),
        invitations: await call(invitations, 'GET', { person, query: { orgId: orgs.own.id } }),
        invite: await call(invitations, 'POST', { person, body: { orgId: orgs.own.id, email: `${RUN_ID}-x@test.local` } }),
        logo: await call(orgLogo, 'GET', { person, query: { org_id: orgs.own.id } }),
        organization: await call(organizations, 'PATCH', { person, body: { add_default_permissions: true } }),
      };
      for (const [name, result] of Object.entries(calls)) {
        assert.equal(result.status, 403, `${key} ${name}: ${result.status} ${JSON.stringify(result.body)}`);
      }
    }
  });

  it('a member may read the logo, but only an admin manages the org', async () => {
    assert.equal((await call(orgLogo, 'GET', { person: people.member, query: { org_id: orgs.own.id } })).status, 200);
    assert.equal((await call(directory, 'GET', { person: people.admin, query: { orgId: orgs.own.id } })).status, 200);
    assert.equal((await call(orgMemberships, 'PATCH', { person: people.member, path: memberships.member.id, body: { role: 'admin' } })).status, 403);
    assert.equal((await call(organizations, 'PATCH', { person: people.member, body: { add_default_permissions: true } })).status, 403);
  });

  it('the org list of a user holds only orgs with an active membership', async () => {
    const own = await call(userContext, 'GET', { person: people.admin, org: null });
    assert.deepEqual(own.body.organizations.map((org) => org.id), [orgs.own.id]);
    const former = await call(userContext, 'GET', { person: people.formerAdmin, org: null });
    assert.equal(former.status, 200);
    assert.deepEqual(former.body.organizations, []);
  });

  it('the invited person can decline an invitation', async () => {
    const invitation = await insertRow('org_invitations', {
      org_id: orgs.own.id, email: people.formerAdmin.email, invited_by: people.owner.id, token: randomUUID(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const declined = await call(invitations, 'POST', { person: people.formerAdmin, path: `${invitation.id}/decline` });
    assert.equal(declined.status, 200, JSON.stringify(declined.body));
    const { data } = await db.from('org_invitations').select('status').eq('id', invitation.id).single();
    assert.equal(data.status, 'declined');
  });

  it('accepting an invitation turns an old membership back on, as a member', async () => {
    const invitation = await insertRow('org_invitations', {
      org_id: orgs.own.id, email: people.formerAdmin.email, invited_by: people.owner.id, token: randomUUID(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const accepted = await call(invitations, 'POST', { person: people.formerAdmin, path: `${invitation.id}/accept` });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const { data } = await db.from('org_memberships').select('role, is_active').eq('id', memberships.formerAdmin.id).single();
    assert.deepEqual(data, { role: 'member', is_active: true });
    await setMembership('formerAdmin', { role: 'admin', is_active: false });
  });
});

describe('the role in the org', () => {
  it('an invited office employee joins with the office role, and an invited instructor as a member', async () => {
    const mailServer = createServer((req, res) => {
      req.resume().on('end', () => res.writeHead(201, { 'Content-Type': 'application/json' }).end('{"messageId":"test"}'));
    });
    await new Promise((resolve) => { mailServer.listen(0, '127.0.0.1', resolve); });
    const env = {
      APP_PUBLIC_APP_URL: 'https://app.example.com', BREVO_API_KEY: 'test', BREVO_SENDER_EMAIL: 'sender@test.local',
      BREVO_BASE_URL: `http://127.0.0.1:${mailServer.address().port}`,
    };
    try {
      for (const [employeeType, role] of [['office', 'office'], ['instructor', 'member']]) {
        const key = `invited-${employeeType}`;
        await createPerson(key);
        const employee = await insertRow('Employees', {
          org_id: orgs.own.id, employee_id: `${RUN_ID}-${employeeType}`, first_name: 'א', last_name: 'ב', employee_type: employeeType,
        });
        const invited = await call(instructorsLinkUser, 'POST', {
          person: people.admin, env, body: { org_id: orgs.own.id, employee_id: employee.id, email: people[key].email },
        });
        assert.equal(invited.status, 200, JSON.stringify(invited.body));
        const accepted = await call(invitations, 'POST', { person: people[key], path: `${invited.body.invitation_id}/accept` });
        assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
        assert.equal(await ensureMembership(db, orgs.own.id, people[key].id), role);
      }
    } finally {
      mailServer.close();
    }
  });

  it('the office adds and invites an instructor; office staff, a closed account and a wider invitation are for an admin', async () => {
    const mailServer = createServer((req, res) => {
      req.resume().on('end', () => res.writeHead(201, { 'Content-Type': 'application/json' }).end('{"messageId":"test"}'));
    });
    await new Promise((resolve) => { mailServer.listen(0, '127.0.0.1', resolve); });
    const env = {
      APP_PUBLIC_APP_URL: 'https://app.example.com', BREVO_API_KEY: 'test', BREVO_SENDER_EMAIL: 'sender@test.local',
      BREVO_BASE_URL: `http://127.0.0.1:${mailServer.address().port}`,
    };
    await createPerson('officeWorker');
    await insertRow('org_memberships', { org_id: orgs.own.id, user_id: people.officeWorker.id, role: 'office' });
    const add = (person, type, number) => call(instructors, 'POST', {
      person, body: { org_id: orgs.own.id, employee_id: `${RUN_ID}-${number}`, first_name: 'א', last_name: 'ב', employee_type: type },
    });
    const change = (person, id, body) => call(instructors, 'PUT', { person, body: { org_id: orgs.own.id, instructor_id: id, ...body } });
    const invite = (person, id, email, extra = {}) => call(instructorsLinkUser, 'POST', {
      person, env, body: { org_id: orgs.own.id, employee_id: id, email, ...extra },
    });
    const refused = (answer, code) => assert.deepEqual([answer.status, answer.body.code], [403, code], JSON.stringify(answer.body));
    try {
      refused(await add(people.officeWorker, 'office', 'o1'), 'office_type_requires_admin');
      const teacher = (await add(people.officeWorker, 'instructor', 'o2')).body;
      const clerk = (await add(people.admin, 'office', 'o3')).body;
      refused(await change(people.officeWorker, teacher.id, { employee_type: 'office' }), 'office_type_requires_admin');
      assert.equal((await change(people.officeWorker, clerk.id, { employee_type: 'office', phone: '0501234567' })).status, 200);

      refused(await invite(people.officeWorker, clerk.id, `${RUN_ID}-clerk@test.local`), 'invitation_requires_admin');
      const wide = await invite(people.admin, clerk.id, `${RUN_ID}-clerk@test.local`);
      assert.equal(wide.status, 200, JSON.stringify(wide.body));
      refused(await invite(people.officeWorker, teacher.id, `${RUN_ID}-clerk@test.local`, { resend_pending: true }), 'invitation_requires_admin');
      assert.equal((await call(invitations, 'DELETE', { person: people.officeWorker, path: wide.body.invitation_id })).status, 403);
      refused(await invite(people.officeWorker, teacher.id, people.formerAdmin.email), 'invitation_requires_admin');

      const roleOf = async (answer) => (await db.from('org_invitations').select('role').eq('id', answer.body.invitation_id).single()).data?.role;
      const second = (await add(people.admin, 'instructor', 'o4')).body;
      const asOffice = (person, extra) => invite(person, second.id, `${RUN_ID}-mixed@test.local`, extra);
      refused(await asOffice(people.officeWorker, { role: 'office' }), 'invitation_requires_admin');
      assert.equal(await roleOf(await asOffice(people.admin, { role: 'office' })), 'office', 'gives lessons and works in the office');
      assert.equal(await roleOf(await asOffice(people.admin, { resend_pending: true })), 'office', 'a renewed invitation keeps the role');

      const own = await invite(people.officeWorker, teacher.id, `${RUN_ID}-teacher@test.local`);
      assert.equal(own.status, 200, JSON.stringify(own.body));
      const { data: row } = await db.from('org_invitations').select('role').eq('id', own.body.invitation_id).single();
      assert.equal(row.role, 'member');
      assert.equal((await call(invitations, 'DELETE', { person: people.member, path: own.body.invitation_id })).status, 403);
      assert.equal((await call(invitations, 'DELETE', { person: people.officeWorker, path: own.body.invitation_id })).status, 200);
      const link = await call(instructorsLinkUser, 'PUT', {
        person: people.officeWorker, body: { org_id: orgs.own.id, employee_id: teacher.id, member_user_id: people.member.id },
      });
      assert.equal(link.status, 403);
    } finally {
      mailServer.close();
    }
  });

  it('an instructor always gives lessons; for the office and an admin it is a choice, once no lesson is left', async () => {
    orgs.teaching = await insertRow('organizations', { name: `${RUN_ID} teaching`, slug: `${RUN_ID}-teaching`, created_by: people.owner.id });
    const org = orgs.teaching;
    await createPerson('both');
    await insertRow('org_memberships', { org_id: org.id, user_id: people.admin.id, role: 'admin' });
    const membership = await insertRow('org_memberships', { org_id: org.id, user_id: people.both.id, role: 'member' });
    const employee = await insertRow('Employees', {
      org_id: org.id, first_name: 'א', employee_id: '1', employee_type: 'instructor', user_id: people.both.id,
    });
    const service = await insertRow('Services', { org_id: org.id, name: 'רכיבה', duration_minutes: 45 });
    await insertRow('instructor_service_capabilities', { org_id: org.id, employee_id: employee.id, service_id: service.id });
    const give = (body) => call(orgMemberships, 'PATCH', { person: people.admin, path: membership.id, body });
    const change = (body) => call(instructors, 'PUT', { person: people.admin, org, body: { org_id: org.id, instructor_id: employee.id, ...body } });
    const state = async () => {
      const { data: card } = await db.from('Employees').select('employee_type').eq('id', employee.id).single();
      const { data: member } = await db.from('org_memberships').select('role').eq('id', membership.id).single();
      const calendar = await call(calendarInstructors, 'GET', { person: people.admin, org });
      return [member.role, card.employee_type, calendar.body.some((row) => row.id === employee.id)];
    };

    const asInstructor = await change({ employee_type: 'office' });
    assert.deepEqual([asInstructor.status, asInstructor.body.code], [409, 'instructor_role_teaches'], JSON.stringify(asInstructor.body));

    const lesson = await insertRow('lesson_instances', {
      org_id: org.id, datetime_start: new Date(Date.now() + 86_400_000).toISOString(), duration_minutes: 45,
      instructor_employee_id: employee.id, service_id: service.id, status: 'scheduled', created_source: 'one_time',
    });
    const busy = await give({ role: 'office', teaches: false });
    assert.deepEqual([busy.status, busy.body.code], [409, 'employee_still_teaches'], JSON.stringify(busy.body));
    assert.deepEqual(await state(), ['member', 'instructor', true], 'a refusal saves nothing');
    assert.equal((await give({ role: 'office', teaches: true })).status, 200);
    assert.deepEqual(await state(), ['office', 'instructor', true]);
    assert.equal((await change({ employee_type: 'office' })).body.code, 'employee_still_teaches');

    const { error } = await db.from('lesson_instances').delete().eq('id', lesson.id);
    if (error) throw error;
    assert.equal((await give({ role: 'office', teaches: false })).status, 200, 'the answer changes without a new role');
    assert.deepEqual(await state(), ['office', 'office', false]);
    assert.equal((await give({ role: 'admin', teaches: true })).status, 200);
    assert.deepEqual(await state(), ['admin', 'instructor', true]);
    assert.equal((await give({ role: 'office', teaches: 'yes' })).status, 400);

    // The card and the org's log both say what changed, and by whom.
    const { error: nameError } = await db.from('profiles').upsert([
      { id: people.admin.id, first_name: 'מנהל', last_name: 'בדיקה' }, { id: people.both.id, first_name: 'עובד', last_name: 'בדיקה' },
    ], { onConflict: 'id' });
    if (nameError) throw nameError;
    const activity = await call(employeeActivity, 'GET', { person: people.admin, org, query: { org_id: org.id, employee_id: employee.id } });
    assert.deepEqual(activity.body.items.map((item) => [item.event_type, item.actor, item.metadata.details]), [
      ['member.role_changed', 'מנהל בדיקה', { old_role: 'office', new_role: 'admin', teaches: true }],
      ['instructor.updated', 'מנהל בדיקה', { updated_fields: ['teaches'], teaches: false }],
      ['member.role_changed', 'מנהל בדיקה', { old_role: 'member', new_role: 'office' }],
    ]);
    const log = await call(auditLog, 'GET', { person: people.admin, org, query: { org_id: org.id } });
    const change1 = log.body.logs.find((entry) => entry.action_type === 'member.role_changed');
    assert.deepEqual([change1.user_name, change1.subject_name], ['מנהל בדיקה', 'עובד בדיקה']);
  });

  it('an address without a domain is not invited, and an employee number belongs to one employee', async () => {
    const add = (number) => call(instructors, 'POST', {
      person: people.admin, body: { org_id: orgs.own.id, employee_id: number, first_name: 'ג', last_name: 'ד', employee_type: 'office' },
    });
    const first = await add(`${RUN_ID}-n`);
    assert.ok(first.status < 300, JSON.stringify(first.body));
    const second = await add(`${RUN_ID}-n`);
    assert.deepEqual([second.status, second.body.code], [409, 'duplicate_employee_id'], JSON.stringify(second.body));
    const invited = await call(instructorsLinkUser, 'POST', {
      person: people.admin, body: { org_id: orgs.own.id, employee_id: first.body.id, email: 'someone@example' },
    });
    assert.deepEqual([invited.status, invited.body.code], [400, 'invalid_email'], JSON.stringify(invited.body));
  });

  it('an employee without a number gets the next one, and the identity number is a field of its own', async () => {
    const add = (body, person = people.admin) => call(instructors, 'POST', {
      person, org: orgs.numbers, body: { org_id: orgs.numbers.id, first_name: 'א', employee_type: 'instructor', ...body },
    });
    await createPerson('numbered');
    orgs.numbers = await insertRow('organizations', { name: `${RUN_ID} numbers`, slug: `${RUN_ID}-numbers`, created_by: people.owner.id });
    await insertRow('org_memberships', { org_id: orgs.numbers.id, user_id: people.admin.id, role: 'admin' });
    await insertRow('org_memberships', { org_id: orgs.numbers.id, user_id: people.numbered.id, role: 'member' });

    assert.equal((await add({})).body.employee_id, '1');
    assert.equal((await add({ employee_id: '40' })).body.employee_id, '40');
    await add({ employee_id: '000000018' });
    const together = await Promise.all([1, 2, 3].map(() => add({})));
    assert.deepEqual(together.map((answer) => answer.body.employee_id).sort(), ['41', '42', '43']);

    const linked = (await add({ user_id: people.numbered.id, identity_number: '10004' })).body;
    assert.equal(linked.identity_number, '10004');
    const taken = await add({ identity_number: '0010004' });
    assert.deepEqual([taken.status, taken.body.code], [409, 'duplicate_employee_identity'], JSON.stringify(taken.body));
    assert.deepEqual([(await add({ identity_number: 'abc' })).status], [400]);

    const change = (body) => call(instructors, 'PUT', { person: people.admin, org: orgs.numbers, body: { org_id: orgs.numbers.id, instructor_id: linked.id, ...body } });
    assert.equal((await change({ employee_id: 'S-7' })).body.employee_id, 'S-7');
    assert.equal((await change({ employee_id: '', identity_number: '10005' })).body.employee_id, '44');

    // Only whoever manages the team sees what the person wrote in their own account.
    const { error } = await db.from('profiles').update({ identity_number: '10006' }).eq('id', people.numbered.id);
    if (error) throw error;
    const cardFor = async (person) => (await call(instructors, 'GET', { person, org: orgs.numbers })).body.find((row) => row.id === linked.id);
    assert.deepEqual([(await cardFor(people.admin)).identity_number, (await cardFor(people.admin)).account_identity_number], ['10005', '10006']);
    assert.equal('account_identity_number' in await cardFor(people.numbered), false);
  });

  it('two first requests of a new account at the same moment both answer', async () => {
    await createPerson('fresh');
    await db.from('profiles').delete().eq('id', people.fresh.id);
    const answers = await Promise.all([1, 2, 3, 4].map(() => call(me, 'GET', { person: people.fresh, org: null })));
    assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200]);
  });

  it('an admin gives and takes the office role; a member cannot, and an admin does not demote an admin to it', async () => {
    const give = (person, target, role) => call(orgMemberships, 'PATCH', { person, path: memberships[target].id, body: { role } });
    assert.equal((await give(people.member, 'member', 'office')).status, 403);
    assert.equal((await give(people.admin, 'member', 'office')).status, 200);
    assert.equal(await ensureMembership(db, orgs.own.id, people.member.id), 'office');
    assert.equal((await give(people.admin, 'member', 'member')).status, 200);
    const other = await insertRow('org_memberships', { org_id: orgs.own.id, user_id: people.stranger.id, role: 'admin' });
    memberships.otherAdmin = other;
    try {
      assert.equal((await give(people.admin, 'otherAdmin', 'office')).status, 403);
    } finally {
      await db.from('org_memberships').delete().eq('id', other.id);
    }
  });
});

describe('the name of a member', () => {
  it('an admin sets it while the person belongs to no other org', async () => {
    const rename = () => call(orgMemberships, 'PATCH', { person: people.admin, path: memberships.member.id, body: { fullName: 'שם חדש' } });
    assert.equal((await rename()).status, 200);
    const elsewhere = await insertRow('org_memberships', { org_id: orgs.other.id, user_id: people.member.id, role: 'member' });
    const refused = await rename();
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'member_of_other_org');
    const { error } = await db.from('org_memberships').delete().eq('id', elsewhere.id);
    assert.ifError(error);
  });
});

describe('PATCH /api/organizations', () => {
  it('an admin adds the missing permissions; the ones already set keep their value', async () => {
    const { error } = await db.from('organizations').update({ permissions: { logo_enabled: true } }).eq('id', orgs.own.id);
    assert.ifError(error);
    const result = await call(organizations, 'PATCH', { person: people.admin, body: { add_default_permissions: true, permissions: { backup_local_enabled: 'x' } } });
    assert.equal(result.status, 200);
    const stored = await permissionsOf(orgs.own);
    assert.deepEqual(result.body, { permissions: stored });
    assert.equal(stored.logo_enabled, true);
    assert.ok('backup_local_enabled' in stored);
    assert.notEqual(stored.backup_local_enabled, 'x');
    assert.deepEqual(await permissionsOf(orgs.other), { logo_enabled: true });
  });

  it('an unknown request changes nothing, and no token is 401', async () => {
    assert.equal((await call(organizations, 'PATCH', { person: people.admin, body: { name: 'x' } })).status, 400);
    assert.equal((await call(organizations, 'PATCH', { body: { add_default_permissions: true } })).status, 401);
  });
});

describe('what the public and account endpoints tell', () => {
  it('an invitation looked up by its token says nothing about the account behind the address', async () => {
    const token = randomUUID();
    await insertRow('org_invitations', {
      org_id: orgs.own.id, email: people.invitee.email, invited_by: people.owner.id, token,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const { status, body } = await call(invitations, 'GET', { org: null, path: `token/${token}` });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.invitation).sort(), ['createdAt', 'email', 'expiresAt', 'id', 'orgId', 'orgName', 'status']);
  });

  it('a duplicate identity number is refused without saying whose it is', async () => {
    const identity = '000000018';
    const { error } = await db.from('profiles').update({ identity_number: identity }).eq('id', people.owner.id);
    assert.ifError(error);
    const { status, body } = await call(me, 'PATCH', {
      person: people.member, body: { first_name: 'א', last_name: 'ב', identity_number: identity, phone: '0501234567' },
    });
    assert.equal(status, 409, JSON.stringify(body));
    assert.deepEqual(body, { message: 'duplicate_identity_number' });
  });

  it('password reset mails go to one address at most three times an hour, with the same answer after that', async () => {
    const email = people.invitee.email;
    for (let index = 0; index < 3; index += 1) {
      await insertRow('email_log', { email_type: 'password_reset', to_email: email, status: 'sent' });
    }
    // Without mail settings a send would fail with a 5xx, so 200 proves nothing was sent.
    const limited = await call(passwordReset, 'POST', { org: null, body: { email } });
    assert.deepEqual(limited, { status: 200, body: { message: 'password_reset_requested' } });
    const allowed = await call(passwordReset, 'POST', { org: null, body: { email: people.member.email } });
    assert.equal(allowed.status, 502);
  });
});

describe('the links in the mails', () => {
  it('use the configured address, not one the request names', async () => {
    const mails = [];
    const mailServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        mails.push(JSON.parse(body));
        res.writeHead(201, { 'Content-Type': 'application/json' }).end('{"messageId":"test"}');
      });
    });
    await new Promise((resolve) => { mailServer.listen(0, '127.0.0.1', resolve); });
    const env = {
      APP_PUBLIC_APP_URL: 'https://app.example.com',
      BREVO_API_KEY: 'test',
      BREVO_SENDER_EMAIL: 'sender@test.local',
      BREVO_BASE_URL: `http://127.0.0.1:${mailServer.address().port}`,
    };
    const headers = { origin: 'https://elsewhere.example', referer: 'https://elsewhere.example/', 'x-forwarded-host': 'elsewhere.example' };
    const newAddress = `${RUN_ID}-new@test.local`;
    try {
      const reset = await call(passwordReset, 'POST', { org: null, body: { email: people.admin.email }, env, headers });
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      for (const email of [newAddress, people.stranger.email]) {
        const invited = await call(invitations, 'POST', {
          person: people.admin, env, headers, body: { orgId: orgs.own.id, email, redirectTo: 'https://elsewhere.example/x' },
        });
        assert.equal(invited.status, 201, JSON.stringify(invited.body));
      }
    } finally {
      mailServer.close();
      const invitedUser = await findAuthUserByEmail(db, newAddress);
      if (invitedUser) people.invitedNew = { id: invitedUser.id };
    }
    assert.equal(mails.length, 3);
    for (const mail of mails) {
      const text = JSON.stringify(mail);
      assert.match(text, /https:\/\/app\.example\.com\//);
      assert.doesNotMatch(text, /elsewhere\.example/);
    }
  });
});

describe('who did it, in the audit log', () => {
  it('names the person when the row holds only their user id', async () => {
    const employee = await insertRow('Employees', { org_id: orgs.own.id, employee_id: RUN_ID, first_name: 'א', last_name: 'ב' });
    await insertRow('audit_log', {
      org_id: orgs.own.id, actor_user_id: people.owner.id, event_type: 'access.employee', action_category: 'instructors',
      resource_type: 'instructor', resource_id: employee.id,
    });

    const log = await call(auditLog, 'GET', { person: people.admin, query: { resource_id: employee.id } });
    assert.equal(log.status, 200, JSON.stringify(log.body));
    assert.deepEqual(log.body.logs.map((row) => row.user_name), ['owner']);

    const activity = await call(employeeActivity, 'GET', { person: people.admin, query: { employee_id: employee.id } });
    assert.equal(activity.status, 200, JSON.stringify(activity.body));
    assert.deepEqual(activity.body.items.map((row) => row.actor), ['owner']);
  });
});

describe('identity numbers are unique inside an org only', () => {
  it('the same number is allowed in two orgs and refused twice in one', async () => {
    const row = (org) => ({ org_id: org.id, first_name: 'א', last_name: 'ב', identity_number: `D-${RUN_ID}` });
    await insertRow('client_profiles', row(orgs.own));
    await insertRow('client_profiles', row(orgs.other));
    const { error } = await db.from('client_profiles').insert(row(orgs.own));
    assert.equal(error?.code, '23505');
  });
});
