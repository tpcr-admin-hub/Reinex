/**
 * Migration 0030 on a database of its own: a schema that is open to the browser roles is closed, and the
 * file may run ahead of the ones before it. Needs a local Supabase Postgres server (throwaway-database.js).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { withThrowawayDatabase } from './throwaway-database.js';

const MIGRATION = readFileSync(new URL('../../database/migrations/0030_browser_access_through_api.sql', import.meta.url), 'utf8');
const VERSION = '0030_browser_access_through_api';

const OPEN_SCHEMA = `
  CREATE TABLE public.profiles (id uuid PRIMARY KEY, first_name text);
  CREATE TABLE public.notes (id serial PRIMARY KEY, org_id uuid);
  CREATE VIEW public.notes_view AS SELECT * FROM public.notes;
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  CREATE POLICY "open" ON public.notes FOR ALL TO authenticated USING (true);
  CREATE FUNCTION public.get_active_org_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
  CREATE FUNCTION public.create_organization(p_name text) RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
  GRANT SELECT (org_id) ON public.notes TO anon;
`;

// A new server has no app_user before the migration, which creates it.
async function access(client) {
  const { rows } = await client.query(`
    SELECT r.role,
      (SELECT coalesce(array_agg(c.relname::text ORDER BY c.relname), '{}') FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v')
          AND has_any_column_privilege(r.role, c.oid, 'SELECT, INSERT, UPDATE')) AS tables,
      (SELECT coalesce(array_agg(p.proname::text ORDER BY p.proname), '{}') FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(r.role, p.oid, 'EXECUTE')) AS functions
    FROM (SELECT rolname AS role FROM pg_roles WHERE rolname IN ('anon', 'app_user', 'authenticated')) AS r ORDER BY r.role`);
  return rows;
}

const recorded = async (client) => (await client.query('SELECT version FROM public.schema_migrations WHERE version = $1', [VERSION])).rowCount === 1;

it('closes an open schema, ahead of its turn and again in its turn, and records itself only then', async () => {
  await withThrowawayDatabase(async ({ connect }) => {
    const client = await connect();
    await client.query(OPEN_SCHEMA);
    const before = await access(client);
    assert.deepEqual(before.find((row) => row.role === 'anon').tables, ['notes', 'notes_view', 'profiles']);

    await client.query(MIGRATION);
    assert.deepEqual(await access(client), [
      { role: 'anon', tables: [], functions: [] },
      { role: 'app_user', tables: [], functions: [] },
      { role: 'authenticated', tables: ['profiles'], functions: ['create_organization'] },
    ]);
    const { rows: policies } = await client.query("SELECT policyname FROM pg_policies WHERE schemaname = 'public'");
    assert.deepEqual(policies, [{ policyname: 'profiles_select' }]);
    const { rows: tables } = await client.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity");
    assert.deepEqual(tables, []);
    assert.equal(await recorded(client), false);
    assert.ok((await client.query("SELECT to_regprocedure('public.get_active_org_id()') AS fn")).rows[0].fn, '0006 still needs it');

    // Its turn: 0006 has run, and a file before 0030 may have left something open again.
    await client.query("INSERT INTO public.schema_migrations (version) VALUES ('0006_function_execute_privileges')");
    await client.query('CREATE TABLE public.later (id int); GRANT ALL ON public.later TO authenticated; GRANT EXECUTE ON FUNCTION public.get_active_org_id() TO authenticated');
    await client.query(MIGRATION);
    assert.deepEqual((await access(client)).at(-1), { role: 'authenticated', tables: ['profiles'], functions: ['create_organization'] });
    assert.equal(await recorded(client), true);
    assert.equal((await client.query("SELECT to_regprocedure('public.get_active_org_id()') AS fn")).rows[0].fn, null);
  });
});

it('the service role reads and writes every table afterwards, and new tables too', async () => {
  await withThrowawayDatabase(async ({ connect }) => {
    const client = await connect();
    await client.query(OPEN_SCHEMA);
    await client.query(MIGRATION);
    await client.query('CREATE TABLE public.later (id int)');
    await client.query('SET ROLE service_role');
    await client.query('INSERT INTO public.notes (org_id) VALUES (NULL); INSERT INTO public.later VALUES (1)');
    assert.equal((await client.query('SELECT * FROM public.notes_view')).rowCount, 1);
    await client.query('SET ROLE authenticated');
    await assert.rejects(client.query('SELECT * FROM public.later'), { code: '42501' });
  });
});
