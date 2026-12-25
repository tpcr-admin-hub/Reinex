/* eslint-env node */
/**
 * The storage settings endpoints against a real database (local Supabase stack).
 *
 *   - storage-test-connection: an org admin passes the access check, and a member without the role,
 *     a user of another org and a request without a token are refused before any storage call.
 *   - storage-start-grace-period: starting the grace period writes its audit row with the org, the
 *     event and the acting user.
 *   - org-settings-storage: the access keys never reach the browser, and reconnecting ends the grace period.
 *   - storage-cleanup-expired: deletes only the files of managed storage that is still disconnected.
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
import cleanupExpiredHandler from '../../api/storage-cleanup-expired/index.js';
import storageSettingsHandler from '../../api/org-settings-storage/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { decryptStorageProfile } from '../../api/_shared/storage-encryption.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { startLocalS3Server } from '../support/local-s3-server.js';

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

async function call(handler, { token, orgId, body = {}, method = 'POST', env = {}, headers = {} }) {
  const log = Object.assign(() => {}, { error: () => {}, warn: () => {}, info: () => {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ...env }, log, res: null, bindingData: {} };
  await handler(context, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-org-id': orgId, ...headers },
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

  const env = { SECURITY_ENCRYPTION_SECRET: 'test-only-encryption-secret-0123456789' };
  const settings = (method, body, as = seed.admin) => call(storageSettingsHandler, { token: as.token, orgId: seed.orgId, method, body, env });
  const loadOrg = async () => {
    const { data, error } = await admin.from('organizations')
      .select('storage_profile, storage_grace_ends_at, permissions').eq('id', seed.orgId).single();
    if (error) throw error;
    return data;
  };
  const setOrg = async (change) => {
    const { error } = await admin.from('organizations').update(change).eq('id', seed.orgId);
    if (error) throw error;
  };
  const managed = { mode: 'managed', managed: { namespace: 'test', active: true } };
  const past = () => new Date(Date.now() - 60_000).toISOString();

  it('reconnecting the storage ends the grace period', async () => {
    assert.ok((await loadOrg()).storage_grace_ends_at, 'the grace period is running');
    assert.equal((await settings('DELETE')).status, 200);
    const { status, body } = await settings('PATCH', { action: 'reconnect' });
    assert.equal(status, 200, JSON.stringify(body));
    const org = await loadOrg();
    assert.equal(org.storage_grace_ends_at, null);
    assert.equal(org.storage_profile.disconnected, false);
    assert.notEqual(org.permissions?.storage_access_level, 'read_only_grace');

    await setOrg({ storage_grace_ends_at: past() });
    assert.equal((await settings('POST', { storage_profile: managed })).status, 200);
    assert.equal((await loadOrg()).storage_grace_ends_at, null, 'saving a storage ends it too');
  });

  it('the cleanup refuses a call without the service key', async () => {
    const env = { BACKUP_SERVICE_KEY: 'cleanup-key' };
    assert.equal((await call(cleanupExpiredHandler, { env })).status, 401);
    assert.equal((await call(cleanupExpiredHandler, { env, headers: { 'x-backup-service-key': 'other' } })).status, 401);
    assert.equal((await call(cleanupExpiredHandler, { env: { BACKUP_SERVICE_KEY: '' } })).status, 500);
  });

  it('the cleanup deletes the files of disconnected managed storage only', async () => {
    const storage = await startLocalS3Server();
    try {
      const run = async () => {
        const { status, body } = await call(cleanupExpiredHandler, {
          env: { ...storage.env, BACKUP_SERVICE_KEY: 'cleanup-key' }, headers: { 'x-backup-service-key': 'cleanup-key' }, orgId: seed.orgId,
        });
        assert.equal(status, 200, JSON.stringify(body));
        return body.results?.find((row) => row.org_id === seed.orgId)?.status;
      };
      const key = `managed/${seed.orgId}/students/a.pdf`;
      storage.files.set(key, Buffer.from('x')).set('managed/another-org/a.pdf', Buffer.from('x'));

      await setOrg({ storage_profile: { ...managed, disconnected: false }, storage_grace_ends_at: past() });
      assert.equal(await run(), 'connected_skipped');
      assert.ok(storage.files.has(key));
      assert.equal((await loadOrg()).storage_grace_ends_at, null);

      await setOrg({ storage_profile: { ...managed, disconnected: true }, storage_grace_ends_at: past() });
      storage.state.failDeletes = true;
      assert.equal(await run(), 'error');
      const kept = await loadOrg();
      assert.equal(kept.storage_profile.disconnected, true, 'a failed deletion is tried again');
      assert.ok(kept.storage_grace_ends_at);

      storage.state.failDeletes = false;
      assert.equal(await run(), 'deleted');
      assert.deepEqual([...storage.files.keys()], ['managed/another-org/a.pdf']);
      assert.deepEqual((await loadOrg()).storage_profile, {});
    } finally {
      await storage.close();
    }
  });

  it('shows the access keys as a mask and keeps the stored ones', async () => {
    const byos = { provider: 's3', endpoint: 'https://s3.example.com', region: 'eu', bucket: 'files', access_key_id: 'the-key-id', secret_access_key: 'the-secret-key' };
    const saved = await settings('POST', { storage_profile: { mode: 'byos', byos } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    for (const as of [seed.admin, seed.member]) {
      const shown = await settings('GET', {}, as);
      assert.equal(shown.status, 200);
      assert.doesNotMatch(JSON.stringify([saved.body, shown.body]), /the-key-id|the-secret-key|_credentials/);
      assert.equal(shown.body.storage_profile.byos.secret_access_key, '********');
    }
    const shown = (await settings('GET')).body.storage_profile;
    const before = await loadOrg();
    assert.doesNotMatch(JSON.stringify(before), /the-secret-key/, 'stored encrypted');
    assert.equal((await settings('POST', { storage_profile: { ...shown, byos: { ...shown.byos, region: 'us' } } })).status, 200);
    const stored = decryptStorageProfile((await loadOrg()).storage_profile, env);
    assert.deepEqual([stored.byos.region, stored.byos.access_key_id, stored.byos.secret_access_key], ['us', 'the-key-id', 'the-secret-key']);

    const moved = await settings('POST', { storage_profile: { ...shown, byos: { ...shown.byos, endpoint: 'https://other.example.com' } } });
    assert.deepEqual([moved.status, moved.body.message], [400, 'storage_keys_required']);
    const local = await settings('POST', { storage_profile: { mode: 'byos', byos: { ...byos, endpoint: 'https://127.0.0.1' } } });
    assert.equal(local.status, 400);
  });
});
