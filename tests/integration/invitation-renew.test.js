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
import { after, before, it } from 'node:test';

import linkUserHandler from '../../api/instructors-link-user/index.js';
import invitationsHandler from '../../api/invitations/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, RUN_ID, seedOrg, seedUser } from './students-fixture.js';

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
let env;
let org;
after(async () => {
  mailServer.close();
  await cleanupTestOrgs(cleanup);
});
before(async () => {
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
