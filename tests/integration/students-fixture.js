/**
 * The seed and request helpers of the students integration tests: a new org on each run, users with
 * a role and a token, and an in-process call of an API handler. The file that uses it calls
 * `cleanupTestOrgs(cleanup)` in an `after` hook.
 *
 * Refuses any Supabase URL that is not on this machine.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import process from 'node:process';
import { createClient } from '@supabase/supabase-js';

import { createActorClient } from '../../api/_shared/history-actor.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('The integration tests seed data; they run only against a local Supabase stack.');
  process.exit(1);
}

export const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

/** What the test created; passed to cleanupTestOrgs. */
export const cleanup = { orgIds: [], userIds: [] };

/** Seeding is the system's change: history_log needs an actor (api/_shared/history-actor.js). */
export const admin = createActorClient(
  { supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY },
  { system: 'test_seed' },
);

export async function insertRows(table, rows) {
  const { data, error } = await admin.from(table).insert(rows).select('*');
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data;
}

/** Rows of one org, filtered by equality; throws on an error. */
export async function rowsOf(table, orgId, match = {}, columns = '*') {
  const { data, error } = await admin.from(table).select(columns).eq('org_id', orgId).match(match);
  if (error) throw new Error(`read of ${table} failed: ${error.message}`);
  return data;
}

export async function seedUser(label) {
  const email = `${label}-${RUN_ID}@test.local`;
  const password = crypto.randomBytes(12).toString('hex');
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`create user failed: ${error.message}`);
  cleanup.userIds.push(data.user.id);
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
  return { userId: data.user.id, token: session.session.access_token };
}

/** An org with one admin: { orgId, userId, token }. */
export async function seedOrg(label) {
  const user = await seedUser(label);
  const [org] = await insertRows('organizations', [{
    name: `${label} ${RUN_ID}`, slug: `${label}-${RUN_ID}`, created_by: user.userId,
  }]);
  cleanup.orgIds.push(org.id);
  await insertRows('org_memberships', [{ org_id: org.id, user_id: user.userId, role: 'admin' }]);
  return { orgId: org.id, ...user };
}

/** Another member of the org, as the caller of `call`: { orgId, userId, token }. */
export async function seedMember(org, role, label) {
  const user = await seedUser(label);
  await insertRows('org_memberships', [{ org_id: org.orgId, user_id: user.userId, role }]);
  return { orgId: org.orgId, ...user };
}

/** Calls a handler as a member. Returns { status, body, errors }. */
export async function call(handler, as, method, { body, query = {}, params = {}, env = {}, supabaseUrl = SUPABASE_URL } = {}) {
  const errors = [];
  const log = Object.assign(() => {}, {
    error: (message, details) => errors.push(`${message} ${JSON.stringify(details || {})}`),
    warn: () => {},
    info: () => {},
  });
  const context = { env: { ...env, SUPABASE_URL: supabaseUrl, SUPABASE_SERVICE_ROLE_KEY }, log, res: null, bindingData: params };
  await handler(context, {
    method,
    headers: { authorization: `Bearer ${as.token}`, 'x-org-id': as.orgId },
    query: { org_id: as.orgId, ...query },
    params,
    body: body === undefined ? undefined : { org_id: as.orgId, ...body },
  });
  let responseBody = context.res?.body;
  if (typeof responseBody === 'string') {
    try { responseBody = JSON.parse(responseBody); } catch { /* keep the text */ }
  }
  return { status: context.res?.status ?? 200, body: responseBody, errors };
}

/** The text of a failed assertion: the response and what the handler logged. */
export const explain = (result) => `${result.status} ${JSON.stringify(result.body)} ${result.errors.join(' | ')}`;

/**
 * A server in front of the local Supabase that counts the requests and answers 500 to those
 * `shouldFail(method, path)` picks: `call(..., { supabaseUrl: proxy.url })` shows what a handler does
 * when one of its reads or writes fails, and how many requests it makes.
 */
export async function startProxy(shouldFail = () => false) {
  const target = new URL(SUPABASE_URL);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (shouldFail(req.method, req.url)) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'injected failure', code: 'XX000' }));
      return;
    }
    const upstream = http.request(
      { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
      (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
