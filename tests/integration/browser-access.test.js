/**
 * What a browser session may do with the database directly: only what database/table-privileges.js and
 * database/function-privileges.js list. The test reads the catalog, so a new table, view or function is
 * covered without naming it here.
 *
 * Needs a local Supabase stack: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, and DB_URL (or
 * the local stack's default address). Never run it against a deployed database.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { BROWSER_ROLES, BROWSER_TABLE_GRANTS } from '../../database/table-privileges.js';
import { FUNCTION_EXECUTE_GRANTS } from '../../database/function-privileges.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY, SUPABASE_ANON_KEY: ANON_KEY } = process.env;
if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !ANON_KEY) {
  throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');
}
const dbUrl = new URL(process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres');
for (const url of [dbUrl, new URL(SUPABASE_URL)]) {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('This test runs only against the local stack.');
  }
}

const RUN_ID = `browser-access-${Date.now()}`;
const PASSWORD = `Test-${randomUUID()}`;
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const NO_PRIVILEGE = '42501';

const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SERVICE_ROLE_KEY }, { system: 'test_seed' });
const db = new pg.Client({ connectionString: dbUrl.toString() });
const seed = { users: {}, orgs: {}, clients: {}, memberships: {} };

function browserClient(orgId) {
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: orgId ? { 'x-org-id': orgId } : {} },
  });
}

async function insertRow(table, row) {
  const { data, error } = await admin.from(table).insert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

async function createUser(key, orgId) {
  const email = `${RUN_ID}-${key}@test.local`;
  const { data, error } = await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (error) throw error;
  seed.users[key] = data.user;
  const client = browserClient(orgId);
  const signIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) throw signIn.error;
  seed.clients[key] = client;
}

const refused = (result, what) => {
  assert.equal(result.error?.code, NO_PRIVILEGE, `${what}: ${result.error?.code} ${result.error?.message}`);
  assert.match(result.error.message, /^permission denied for/, what);
};

before(async () => {
  await db.connect();
  const owner = await admin.auth.admin.createUser({ email: `${RUN_ID}-owner@test.local`, password: PASSWORD, email_confirm: true });
  if (owner.error) throw owner.error;
  seed.users.owner = owner.data.user;
  for (const key of ['own', 'other']) {
    seed.orgs[key] = await insertRow('organizations', { name: `${RUN_ID} ${key}`, slug: `${RUN_ID}-${key}`, created_by: seed.users.owner.id });
  }
  await createUser('instructor', seed.orgs.own.id);
  await createUser('removed', seed.orgs.own.id);
  for (const [key, isActive] of [['instructor', true], ['removed', false]]) {
    seed.memberships[key] = await insertRow('org_memberships', {
      org_id: seed.orgs.own.id, user_id: seed.users[key].id, role: 'instructor', is_active: isActive,
    });
    const { error } = await admin.from('profiles').upsert({ id: seed.users[key].id, first_name: key }, { onConflict: 'id' });
    if (error) throw error;
  }
  await insertRow('client_profiles', { org_id: seed.orgs.own.id, first_name: 'א', last_name: 'ב', identity_number: '111111118' });
});

after(async () => {
  await db.end();
  await cleanupTestOrgs({
    orgIds: Object.values(seed.orgs).map((org) => org.id),
    userIds: Object.values(seed.users).map((user) => user.id),
  });
});

describe('the catalog: browser roles hold only the listed privileges', () => {
  it('on every table, view and sequence', async () => {
    const { rows } = await db.query(`
      SELECT c.relname AS name, r.role, p.privilege
      FROM pg_class c
      CROSS JOIN unnest($1::text[]) AS r(role)
      CROSS JOIN unnest($2::text[]) AS p(privilege)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND (has_table_privilege(r.role, c.oid, p.privilege)
          OR (p.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege(r.role, c.oid, p.privilege)))
      UNION ALL
      SELECT c.relname, r.role, 'USAGE' FROM pg_class c CROSS JOIN unnest($1::text[]) AS r(role)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S' AND has_sequence_privilege(r.role, c.oid, 'USAGE, SELECT, UPDATE')
      ORDER BY 1, 2, 3`, [BROWSER_ROLES, TABLE_PRIVILEGES]);
    const expected = BROWSER_TABLE_GRANTS.flatMap((grant) => grant.privileges.map((privilege) => ({ name: grant.table, role: grant.role, privilege })));
    assert.deepEqual(rows, expected);
  });

  it('on every function', async () => {
    const { rows } = await db.query(`
      SELECT p.oid::regprocedure::text AS name, r.role
      FROM pg_proc p CROSS JOIN unnest($1::text[]) AS r(role)
      WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(r.role, p.oid, 'EXECUTE')
      ORDER BY 1, 2`, [BROWSER_ROLES]);
    const listed = FUNCTION_EXECUTE_GRANTS.flatMap((entry) => entry.grants
      .filter((role) => BROWSER_ROLES.includes(role))
      .map((role) => `${entry.signature.replace(/^public\./, '').replace(/,\s+/g, ',')} ${role}`));
    assert.deepEqual(rows.map((row) => `${row.name} ${row.role}`).sort(), listed.sort());
  });

  it('RLS is enabled on every table, and the only policies are the listed ones', async () => {
    const open = await db.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity`);
    assert.deepEqual(open.rows, []);
    const policies = await db.query(`SELECT tablename AS "table", policyname AS policy, roles::text[] AS roles, cmd FROM pg_policies WHERE schemaname = 'public'`);
    assert.deepEqual(policies.rows, BROWSER_TABLE_GRANTS.map((grant) => ({ table: grant.table, policy: grant.policy, roles: [grant.role], cmd: grant.privileges[0] })));
  });

  it('RLS alone shows no row of any table, even to a role that holds the privilege', async () => {
    await db.query('BEGIN');
    try {
      await db.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated; SET LOCAL ROLE authenticated');
      const claims = JSON.stringify({ sub: seed.users.instructor.id, role: 'authenticated' });
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
      for (const table of ['client_profiles', 'org_memberships', 'organizations', 'audit_log', 'history_log']) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM public.${table}`);
        assert.equal(rows[0].n, 0, table);
      }
      const { rows } = await db.query('SELECT id FROM public.profiles');
      assert.deepEqual(rows, [{ id: seed.users.instructor.id }]);
    } finally {
      await db.query('ROLLBACK');
    }
  });

  it('the service role keeps full access to every table', async () => {
    const { rows } = await db.query(`
      SELECT c.relname FROM pg_class c CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p(privilege)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT has_table_privilege('service_role', c.oid, p.privilege)`);
    assert.deepEqual(rows, []);
  });

  it('a new table and a new function start closed to the browser and open to the API', async () => {
    await db.query('BEGIN');
    try {
      await db.query('CREATE TABLE public.browser_access_probe (id int); CREATE FUNCTION public.browser_access_probe_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;');
      const { rows } = await db.query(`
        SELECT r.role, has_table_privilege(r.role, 'public.browser_access_probe', 'SELECT, INSERT, UPDATE, DELETE') AS "table",
          has_function_privilege(r.role, 'public.browser_access_probe_fn()', 'EXECUTE') AS fn
        FROM unnest($1::text[]) AS r(role)`, [[...BROWSER_ROLES, 'service_role']]);
      assert.deepEqual(rows, [
        ...BROWSER_ROLES.map((role) => ({ role, table: false, fn: false })),
        { role: 'service_role', table: true, fn: true },
      ]);
    } finally {
      await db.query('ROLLBACK');
    }
  });
});

describe('through the data API', () => {
  it('a signed-in member and an anonymous visitor reach no table except their own profile', async () => {
    const { rows: tables } = await db.query(`
      SELECT c.relname AS name, c.relkind AS kind, (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum LIMIT 1) AS "column"
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') ORDER BY 1`);
    assert.ok(tables.length > 50, `${tables.length} tables`);
    const sessions = [['member', seed.clients.instructor], ['visitor', browserClient(seed.orgs.own.id)]];
    for (const [who, client] of sessions) {
      for (const { name, kind, column } of tables) {
        const mayRead = who === 'member' && name === 'profiles';
        if (!mayRead) refused(await client.from(name).select(column).limit(1), `${who} reads ${name}`);
        if (kind !== 'r') continue;
        refused(await client.from(name).insert({ [column]: null }), `${who} inserts into ${name}`);
        refused(await client.from(name).update({ [column]: null }).is(column, null), `${who} updates ${name}`);
        refused(await client.from(name).delete().is(column, null), `${who} deletes from ${name}`);
      }
    }
  });

  it('a signed-in user reads their own profile and no other', async () => {
    const { data, error } = await seed.clients.instructor.from('profiles').select('id, is_system_admin');
    assert.ifError(error);
    assert.deepEqual(data, [{ id: seed.users.instructor.id, is_system_admin: false }]);
  });

  it('a member cannot change a membership, and nobody can add one', async () => {
    const member = seed.clients.instructor;
    refused(await member.from('org_memberships').update({ role: 'owner' }).eq('id', seed.memberships.instructor.id), 'role');
    refused(await member.from('org_memberships').update({ is_active: true }).eq('id', seed.memberships.instructor.id), 'is_active');
    refused(await member.from('org_memberships').insert({ org_id: seed.orgs.other.id, user_id: seed.users.instructor.id }), 'join');
    refused(await seed.clients.removed.from('org_memberships').insert({ org_id: seed.orgs.own.id, user_id: seed.users.removed.id }), 'rejoin');
    const { data } = await admin.from('org_memberships').select('role, is_active').eq('user_id', seed.users.instructor.id);
    assert.deepEqual(data, [{ role: 'instructor', is_active: true }]);
  });

  it('a user cannot change, remove or create a profile, and the platform flags stay as they were', async () => {
    const member = seed.clients.instructor;
    const id = seed.users.instructor.id;
    for (const change of [{ is_system_admin: true }, { can_create_organizations: true }, { max_owned_organizations: 9 }, { first_name: 'x' }]) {
      refused(await member.from('profiles').update(change).eq('id', id), Object.keys(change)[0]);
    }
    refused(await member.from('profiles').delete().eq('id', id), 'delete');
    refused(await member.from('profiles').insert({ id }), 'insert');
    const { data } = await admin.from('profiles').select('is_system_admin, can_create_organizations, max_owned_organizations').eq('id', id).single();
    assert.deepEqual(data, { is_system_admin: false, can_create_organizations: false, max_owned_organizations: null });
  });

  it('a user without the creation permission cannot create an organisation', async () => {
    const { error } = await seed.clients.instructor.rpc('create_organization', { p_name: RUN_ID });
    assert.match(error?.message || '', /not_authorized_to_create_organization/);
  });

  it('login works as before: the profile bootstrap function answers for the signed-in user', async () => {
    const { data, error } = await seed.clients.instructor.rpc('ensure_my_profile_exists', { p_full_name: 'x', p_locale: 'he' });
    assert.ifError(error);
    assert.equal(data, seed.users.instructor.id);
  });
});
