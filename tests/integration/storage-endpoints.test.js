/* eslint-env node */
/**
 * The storage settings endpoints against a real database (local Supabase stack).
 *
 *   - storage-test-connection: an org admin passes the access check, and a member without the role,
 *     a user of another org and a request without a token are refused before any storage call.
 *   - storage-start-grace-period: starting the grace period writes its audit row with the org, the
 *     event and the acting user.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import testConnectionHandler from '../../api/storage-test-connection/index.js';
import startGraceHandler from '../../api/storage-start-grace-period/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}

const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });

// What this file created; the after hook removes it (cleanup-test-orgs.js).
const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

async function createSignedInUser(label) {
  const email = `storage-${label}-${RUN_ID}@test.local`;
  const password = crypto.randomBytes(12).toString('hex');
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error(`create user failed: ${error.message}`);
  cleanup.userIds.push(created.user.id);
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
  return { userId: created.user.id, email, token: session.session.access_token };
}

async function call(handler, { token, orgId, body = {} }) {
  const log = Object.assign(() => {}, { error: () => {}, warn: () => {}, info: () => {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log, res: null, bindingData: {} };
  await handler(context, {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-org-id': orgId },
    query: {},
    params: {},
    body,
  });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}

describe('storage settings endpoints (local stack)', () => {
  const seed = {};

  before(async () => {
    [seed.admin, seed.member, seed.stranger] = await Promise.all([
      createSignedInUser('admin'), createSignedInUser('member'), createSignedInUser('stranger'),
    ]);
    const { data: org, error } = await admin
      .from('organizations')
      .insert({
        name: `storage ${RUN_ID}`,
        slug: `storage-${RUN_ID}`,
        created_by: seed.admin.userId,
        storage_profile: { mode: 'managed', managed: { namespace: 'test', active: true } },
      })
      .select('id')
      .single();
    if (error) throw new Error(`insert org failed: ${error.message}`);
    cleanup.orgIds.push(org.id);
    seed.orgId = org.id;
    const { error: memberError } = await admin.from('org_memberships').insert([
      { org_id: org.id, user_id: seed.admin.userId, role: 'admin' },
      { org_id: org.id, user_id: seed.member.userId, role: 'instructor' },
    ]);
    if (memberError) throw new Error(`insert membership failed: ${memberError.message}`);
  });

  it('lets an org admin through the access check of the connection test', async () => {
    // An invalid profile is refused by its own validation, which runs only after the access check,
    // so no storage service is contacted.
    const { status, body } = await call(testConnectionHandler, {
      token: seed.admin.token, orgId: seed.orgId, body: { storage_profile: { mode: 'nowhere' } },
    });
    assert.equal(status, 400);
    assert.equal(body.error, 'invalid_storage_profile');
  });

  it('refuses the connection test to a non-admin member, another org\'s user and no token', async () => {
    const body = { storage_profile: { mode: 'nowhere' } };
    const member = await call(testConnectionHandler, { token: seed.member.token, orgId: seed.orgId, body });
    assert.deepEqual([member.status, member.body.message], [403, 'admin_or_owner_required']);
    const stranger = await call(testConnectionHandler, { token: seed.stranger.token, orgId: seed.orgId, body });
    assert.deepEqual([stranger.status, stranger.body.message], [403, 'not_a_member']);
    const anonymous = await call(testConnectionHandler, { token: null, orgId: seed.orgId, body });
    assert.equal(anonymous.status, 401);
  });

  it('audits the start of the grace period with the acting user', async () => {
    const { status, body } = await call(startGraceHandler, { token: seed.admin.token, orgId: seed.orgId });
    assert.equal(status, 200, JSON.stringify(body));
    const { data: rows, error } = await admin
      .from('audit_log')
      .select('actor_user_id, actor_role, action_category, details')
      .eq('org_id', seed.orgId)
      .eq('event_type', 'storage.grace_period_started');
    assert.equal(error, null);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor_user_id, seed.admin.userId);
    assert.equal(rows[0].actor_role, 'admin');
    assert.equal(rows[0].action_category, 'storage');
    assert.equal(rows[0].details.grace_ends_at, body.grace_ends_at);
  });
});
