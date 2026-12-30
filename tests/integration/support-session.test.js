/**
 * A support session (a system admin works as another user), against a real database (local Supabase
 * stack): its sign-in ends on the server together with it.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { after, before, test } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import exitSession from '../../api/system-admin-impersonation-exit/index.js';
import listSessions from '../../api/system-admin-impersonation-list/index.js';
import startSession from '../../api/system-admin-impersonation-start/index.js';
import userContext from '../../api/user-context/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');
}

const RUN_ID = `support-${Date.now()}-${randomBytes(3).toString('hex')}`;
const PASSWORD = `Test-${randomUUID()}`;
const db = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const people = {};
const orgIds = [];

const browser = () => createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

async function createPerson(key, profile = {}) {
  const email = `${RUN_ID}-${key}@test.local`;
  const { data, error } = await db.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error) throw error;
  people[key] = { id: data.user.id, email };
  const saved = await db.from('profiles').upsert({ id: data.user.id, first_name: key, ...profile }, { onConflict: 'id' });
  if (saved.error) throw saved.error;
  const signIn = await browser().auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) throw signIn.error;
  people[key].token = signIn.data.session.access_token;
}

async function call(handler, method, token, { body, query = {} } = {}) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  // The local-only setting stands in for the authenticator app of the admin.
  const env = { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SYSTEM_ADMIN_ALLOW_WITHOUT_MFA: 'true' };
  const context = { env, log, res: null, bindingData: {} };
  await handler(context, { method, headers: { authorization: `Bearer ${token}` }, query, params: {}, body });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}

async function open() {
  const started = await call(startSession, 'POST', people.admin.token, {
    body: { target_email: people.target.email, reason: 'support test', duration_minutes: 30 },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return started.body;
}

const statusOf = async (token) => (await call(userContext, 'GET', token)).status;
const readRow = async (id) => {
  const { data, error } = await db.from('impersonation_sessions').select('*').eq('id', id).single();
  if (error) throw error;
  return data;
};

before(async () => {
  await createPerson('admin', { is_system_admin: true });
  await createPerson('target');
});

after(async () => {
  await db.from('impersonation_sessions').delete().eq('admin_user_id', people.admin.id);
  await cleanupTestOrgs({ orgIds, userIds: Object.values(people).map((person) => person.id) });
});

test('the sign-in works while the session is open, and exit ends it without touching the user\'s own', async () => {
  const session = await open();
  assert.equal(await statusOf(session.access_token), 200);

  const ended = await call(exitSession, 'POST', people.admin.token, { body: { session_id: session.session_id } });
  assert.deepEqual([ended.status, ended.body.status], [200, 'ended']);
  assert.equal(await statusOf(session.access_token), 401);
  assert.ok((await browser().auth.refreshSession({ refresh_token: session.refresh_token })).error);
  assert.equal(await statusOf(people.target.token), 200);
  assert.equal(await statusOf(people.admin.token), 200);

  const again = await call(exitSession, 'POST', people.admin.token, { body: { session_id: session.session_id } });
  assert.deepEqual([again.status, again.body.status], [200, 'already_ended']);
});

test('a session for an org opens only when the user has access to it', async () => {
  const orgs = {};
  for (const key of ['own', 'foreign', 'left']) {
    const { data, error } = await db.from('organizations')
      .insert({ name: `${RUN_ID} ${key}`, slug: `${RUN_ID}-${key}`, created_by: people.admin.id }).select('id, name').single();
    if (error) throw error;
    orgs[key] = data;
    orgIds.push(data.id);
  }
  const { error } = await db.from('org_memberships').insert([
    { org_id: orgs.own.id, user_id: people.target.id, role: 'member', is_active: true },
    { org_id: orgs.left.id, user_id: people.target.id, role: 'member', is_active: false },
  ]);
  if (error) throw error;
  const openAt = (orgId) => call(startSession, 'POST', people.admin.token, {
    body: { target_email: people.target.email, reason: 'support test', target_org_id: orgId },
  });
  const answers = await Promise.all([orgs.foreign.id, orgs.left.id, randomUUID(), 'x'].map(openAt));
  assert.deepEqual(answers.map(({ status, body }) => [status, body.message]), [
    [409, 'target_not_in_org'], [409, 'target_not_in_org'], [404, 'target_org_not_found'], [400, 'invalid_org_id'],
  ]);
  assert.equal(answers.some(({ body }) => body.access_token), false);

  const opened = await openAt(orgs.own.id);
  assert.deepEqual([opened.status, opened.body.target_org_id, opened.body.target_org_name], [200, orgs.own.id, orgs.own.name]);
  assert.equal((await call(exitSession, 'POST', people.admin.token, { body: { session_id: opened.body.session_id } })).status, 200);
});

test('a revoke from the queue ends the sign-in', async () => {
  const session = await open();
  const revoked = await call(exitSession, 'POST', people.admin.token, {
    body: { session_id: session.session_id, force_revoke: true, reason: 'left open' },
  });
  assert.equal(revoked.status, 200);
  assert.equal(await statusOf(session.access_token), 401);
  const row = await readRow(session.session_id);
  assert.deepEqual([row.status, row.ended_reason, row.ended_by_user_id], ['revoked', 'left open', people.admin.id]);
});

test('after its time the session cannot be renewed, and the next look at the queue ends it', async () => {
  const session = await open();
  const row = await readRow(session.session_id);
  const past = new Date(Date.now() - 1000).toISOString();
  const { error } = await db.from('impersonation_sessions').update({ expires_at: past }).eq('id', session.session_id);
  if (error) throw error;
  const bound = await db.rpc('bind_impersonation_session', { p_session_id: session.session_id, p_auth_session_id: row.auth_session_id });
  assert.equal(bound.data, true);
  assert.ok((await browser().auth.refreshSession({ refresh_token: session.refresh_token })).error);

  const listed = await call(listSessions, 'GET', people.admin.token, { query: { target_email: people.target.email } });
  assert.equal(listed.body.sessions.find((item) => item.id === session.session_id).status, 'expired');
  assert.equal(await statusOf(session.access_token), 401);
});

test('after its time the next membership check of anyone ends the sign-in', async () => {
  const session = await open();
  const past = new Date(Date.now() - 1000).toISOString();
  const { error } = await db.from('impersonation_sessions').update({ expires_at: past }).eq('id', session.session_id);
  if (error) throw error;
  // A fresh copy of the module: the check runs at most once a minute per process.
  const { ensureMembership } = await import('../../api/_shared/org-bff.js?fresh-support-session-check');
  assert.equal(await ensureMembership(db, randomUUID(), people.admin.id), null);
  assert.equal(await statusOf(session.access_token), 401);
  assert.equal((await readRow(session.session_id)).status, 'expired');
});

test('only a sign-in of the target user can be tied to a session', async () => {
  const session = await open();
  const other = JSON.parse(Buffer.from(people.admin.token.split('.')[1], 'base64url').toString('utf8')).session_id;
  const bound = await db.rpc('bind_impersonation_session', { p_session_id: session.session_id, p_auth_session_id: other });
  assert.equal(bound.data, false);
});
