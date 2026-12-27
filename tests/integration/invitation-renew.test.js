/* eslint-env node */
/**
 * Inviting a person again: an invitation that expired is renewed, the link in the e-mail is the one
 * that is saved, and two open invitations to one address do not stop the next one. The mail provider
 * is a local server that only keeps what it was sent.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import process from 'node:process';
import { after, before, it } from 'node:test';
import pg from 'pg';

import linkUserHandler from '../../api/instructors-link-user/index.js';
import invitationsHandler from '../../api/invitations/index.js';
import membershipsHandler from '../../api/org-memberships/index.js';
import userContextHandler from '../../api/user-context/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, RUN_ID, seedMember, seedOrg, seedUser } from './students-fixture.js';

const mails = [];
const mailServer = http.createServer((req, res) => {
  const parts = [];
  req.on('data', (part) => parts.push(part));
  req.on('end', () => {
    mails.push(JSON.parse(Buffer.concat(parts).toString() || '{}'));
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end('{"messageId":"local"}');
  });
});
const db = new pg.Client({ connectionString: process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' });
let env;
let org;
after(async () => {
  mailServer.close();
  await db.end();
  await cleanupTestOrgs(cleanup);
});
before(async () => {
  await db.connect();
  await new Promise((resolve) => { mailServer.listen(0, '127.0.0.1', resolve); });
  env = {
    BREVO_API_KEY: 'local', BREVO_SENDER_EMAIL: 'farm@test.local', BREVO_BASE_URL: `http://127.0.0.1:${mailServer.address().port}`,
  };
  org = await seedOrg('invite-renew');
});

const DAY = 24 * 60 * 60 * 1000;
/** A person with an account who was invited before: one invitation per given number of days left. */
async function invitedBefore(label, daysLeft) {
  await seedUser(label);
  const email = `${label}-${RUN_ID}@test.local`;
  await insertRows('org_invitations', daysLeft.map((days) => ({
    org_id: org.orgId, email, role: 'instructor', invited_by: org.userId, token: crypto.randomUUID(), expires_at: new Date(Date.now() + days * DAY).toISOString(),
  })));
  return email;
}

async function assertRenewed(email) {
  const open = (await rowsOf('org_invitations', org.orgId, { email })).filter((row) => row.status === 'pending' && new Date(row.expires_at) > new Date());
  assert.equal(open.length, 1);
  assert.equal(mails.length, 1);
  assert.ok(JSON.stringify(mails[0]).includes(open[0].token), 'the e-mail holds the link that works');
  mails.length = 0;
}

it('an employee whose invitation expired is invited again', async () => {
  const email = await invitedBefore('renew-employee', [-1]);
  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'רות', last_name: 'לוי', employee_id: 'inv-1', employee_type: 'instructor', email }]);
  const answer = await call(linkUserHandler, org, 'POST', { env, body: { employee_id: employee.id, email } });
  assert.equal(answer.status, 200, explain(answer));
  await assertRenewed(email);
});

it('a member whose invitation expired is invited again', async () => {
  const email = await invitedBefore('renew-member', [-1]);
  const answer = await call(invitationsHandler, org, 'POST', { env, body: { orgId: org.orgId, email } });
  assert.equal(answer.status, 201, explain(answer));
  await assertRenewed(email);
});

it('two open invitations to one address are answered as one that is waiting', async () => {
  const email = await invitedBefore('renew-twice', [3, 5]);
  const answer = await call(invitationsHandler, org, 'POST', { env, body: { orgId: org.orgId, email } });
  assert.deepEqual([answer.status, answer.body.message], [409, 'invitation_already_pending'], explain(answer));
  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'אבי', last_name: 'כהן', employee_id: 'inv-2', employee_type: 'instructor', email }]);
  const linked = await call(linkUserHandler, org, 'POST', { env, body: { employee_id: employee.id, email } });
  assert.deepEqual([linked.status, linked.body.message], [409, 'invitation_already_pending'], explain(linked));
  assert.equal(mails.length, 0);
});

const accept = (as, invitationId) => call(invitationsHandler, { ...as, orgId: org.orgId }, 'POST', { env, params: { restOfPath: `${invitationId}/accept` } });
const roleOf = async (userId) => (await rowsOf('org_memberships', org.orgId, { user_id: userId })).map((row) => [row.role, row.is_active]);

it('an old invitation does not change the role of a member, and accepting one closes the others', async () => {
  const user = await seedUser('accept-role');
  const email = `accept-role-${RUN_ID}@test.local`;
  const invite = () => ({ org_id: org.orgId, email, role: 'instructor', invited_by: org.userId, token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3 * DAY).toISOString() });
  const [first, second] = await insertRows('org_invitations', [invite(), invite()]);
  const joined = await accept(user, first.id);
  assert.equal(joined.status, 200, explain(joined));
  assert.deepEqual(await roleOf(user.userId), [['member', true]]);
  assert.equal((await rowsOf('org_invitations', org.orgId, { id: second.id }))[0].status, 'revoked');

  const [later] = await insertRows('org_invitations', [invite()]);
  const { error } = await admin.from('org_memberships').update({ role: 'admin' }).eq('org_id', org.orgId).eq('user_id', user.userId);
  assert.ifError(error);
  const again = await accept(user, later.id);
  assert.equal(again.status, 200, explain(again));
  assert.deepEqual(await roleOf(user.userId), [['admin', true]]);
});

it('one user is linked to one employee file', async () => {
  const user = await seedUser('accept-two');
  const email = `accept-two-${RUN_ID}@test.local`;
  const [invitation] = await insertRows('org_invitations', [{ org_id: org.orgId, email, role: 'instructor', invited_by: org.userId, token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3 * DAY).toISOString() }]);
  await insertRows('Employees', [
    { org_id: org.orgId, first_name: 'א', last_name: 'ב', employee_id: 'inv-3', employee_type: 'instructor', user_id: user.userId },
    { org_id: org.orgId, first_name: 'א', last_name: 'ב', employee_id: 'inv-4', employee_type: 'instructor', metadata: { invitation_pending: { invitation_id: invitation.id } } },
  ].map((row) => ({ user_id: null, metadata: {}, ...row })));
  const answer = await accept(user, invitation.id);
  assert.deepEqual([answer.status, answer.body.message], [409, 'member_already_linked'], explain(answer));
  assert.equal((await rowsOf('Employees', org.orgId, { user_id: user.userId })).length, 1);
});

it('a member who was removed is invited back from the employee file', async () => {
  const member = await seedMember(org, 'member', 'invite-back');
  const email = `invite-back-${RUN_ID}@test.local`;
  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'גל', last_name: 'לוי', employee_id: 'inv-5', employee_type: 'instructor', user_id: member.userId, email }]);
  const [membership] = await rowsOf('org_memberships', org.orgId, { user_id: member.userId });
  const removed = await call(membershipsHandler, org, 'DELETE', { params: { restOfPath: membership.id } });
  assert.equal(removed.status, 200, explain(removed));
  const file = async () => (await rowsOf('Employees', org.orgId, { id: employee.id }))[0];
  assert.deepEqual([(await file()).user_id, (await file()).is_active], [null, true]);

  const invited = await call(linkUserHandler, org, 'POST', { env, body: { employee_id: employee.id, email } });
  assert.equal(invited.status, 200, explain(invited));
  const joined = await accept(member, invited.body.invitation_id);
  assert.equal(joined.status, 200, explain(joined));
  assert.equal((await file()).user_id, member.userId);
});

it('an invitation sent to a wrong address stops when the employee is invited to another, or when it is cancelled', async () => {
  const wrong = await seedUser('invite-wrong');
  const right = await seedUser('invite-right');
  const address = (label) => `${label}-${RUN_ID}@test.local`;
  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'נגה', last_name: 'לוי', employee_id: 'inv-7', employee_type: 'instructor' }]);
  const invite = async (label) => {
    const answer = await call(linkUserHandler, org, 'POST', { env, body: { employee_id: employee.id, email: address(label) } });
    assert.equal(answer.status, 200, explain(answer));
    return answer.body.invitation_id;
  };
  const statusOf = async (id) => (await rowsOf('org_invitations', org.orgId, { id }))[0].status;
  const pending = async () => (await rowsOf('Employees', org.orgId, { id: employee.id }))[0].metadata?.invitation_pending;

  const first = await invite('invite-wrong');
  const second = await invite('invite-right');
  assert.deepEqual([await statusOf(first), await statusOf(second)], ['revoked', 'pending']);
  assert.equal((await pending()).email, address('invite-right'));
  assert.ok(new Date((await pending()).expires_at) > new Date());
  const refused = await accept(wrong, first);
  assert.deepEqual([refused.status, refused.body.message], [409, 'invitation_not_pending'], explain(refused));
  assert.deepEqual(await roleOf(wrong.userId), []);

  const cancel = (id, as = org) => call(invitationsHandler, { ...as, orgId: org.orgId }, 'DELETE', { env, params: { restOfPath: id } });
  assert.equal((await cancel(second, right)).status, 403);
  const cancelled = await cancel(second);
  assert.equal(cancelled.status, 200, explain(cancelled));
  assert.equal(await statusOf(second), 'revoked');
  assert.equal(await pending(), undefined);
  assert.equal((await accept(right, second)).status, 409);
  assert.deepEqual(await roleOf(right.userId), []);

  // Declined, and then linked to the account of a member instead of a waiting invitation.
  const third = await invite('invite-right');
  const declined = await call(invitationsHandler, { ...right, orgId: org.orgId }, 'POST', { env, params: { restOfPath: `${third}/decline` } });
  assert.equal(declined.status, 200, explain(declined));
  assert.equal(await pending(), undefined);
  const fourth = await invite('invite-wrong');
  const member = await seedMember(org, 'member', 'invite-linked');
  const linked = await call(linkUserHandler, org, 'PUT', { env, body: { employee_id: employee.id, member_user_id: member.userId } });
  assert.equal(linked.status, 200, explain(linked));
  assert.deepEqual([await statusOf(fourth), await pending()], ['revoked', undefined]);
  mails.length = 0;
});

it('an invitation opens nothing while the employee file is disabled, and works again when it is enabled', async () => {
  const user = await seedUser('accept-disabled');
  const email = `accept-disabled-${RUN_ID}@test.local`;
  const [invitation] = await insertRows('org_invitations', [{ org_id: org.orgId, email, role: 'instructor', invited_by: org.userId, token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3 * DAY).toISOString() }]);
  const [employee] = await insertRows('Employees', [{
    org_id: org.orgId, first_name: 'א', last_name: 'ב', employee_id: 'inv-6', employee_type: 'instructor', metadata: { invitation_pending: { invitation_id: invitation.id } },
  }]);
  const setActive = (value) => admin.rpc('set_employee_active', { p_org_id: org.orgId, p_employee_id: employee.id, p_is_active: value });
  await setActive(false);
  const refused = await accept(user, invitation.id);
  assert.deepEqual([refused.status, refused.body.message], [409, 'employee_inactive'], explain(refused));
  assert.deepEqual(await roleOf(user.userId), []);
  await setActive(true);
  const joined = await accept(user, invitation.id);
  assert.equal(joined.status, 200, explain(joined));
  assert.deepEqual(await roleOf(user.userId), [['member', true]]);
});

it('an invitation is listed and accepted only for a confirmed address', async () => {
  const user = await seedUser('accept-unconfirmed');
  const email = `accept-unconfirmed-${RUN_ID}@test.local`;
  const [invitation] = await insertRows('org_invitations', [{ org_id: org.orgId, email, role: 'instructor', invited_by: org.userId, token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3 * DAY).toISOString() }]);
  const listed = async () => (await call(userContextHandler, { ...user, orgId: org.orgId }, 'GET', { env })).body.incomingInvites.length;
  const confirmedAt = (value) => db.query('update auth.users set email_confirmed_at = $1 where id = $2', [value, user.userId]);
  await confirmedAt(null);
  assert.equal(await listed(), 0);
  const refused = await accept(user, invitation.id);
  assert.deepEqual([refused.status, refused.body.message], [403, 'email_mismatch'], explain(refused));
  await confirmedAt(new Date());
  assert.equal(await listed(), 1);
});
