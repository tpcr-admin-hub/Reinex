-- 0030_browser_access_through_api
--
-- The browser reads and writes data only through the API, which works with the service role. The roles a
-- browser request can have (anon, authenticated) and app_user keep only this:
--   - authenticated: SELECT on public.profiles, own row only (policy profiles_select);
--   - authenticated: EXECUTE on ensure_my_profile_exists, create_organization, setup_assistant_diagnostics.
-- Every other privilege on the tables, views, sequences and functions of schema public is revoked, the
-- other policies are dropped (RLS stays enabled), and new objects start closed. The lists are
-- database/table-privileges.js and database/function-privileges.js.
--
-- It reads the catalog, so it does not depend on the files before it: it may run on its own ahead of
-- them, and then again in its place. It records itself only when 0006 is recorded, because 0006 needs a
-- function this file drops and grants it again. The end checks the result and fails if a role still
-- holds more. setup-sql.js does the same on every run.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0030', true);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user;
  END IF;
END $$;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS name FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.name);
  END LOOP;
END $$;

DROP POLICY IF EXISTS "profiles_select" ON public.profiles;
CREATE POLICY "profiles_select"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (id = auth.uid());

DO $$
DECLARE
  r record;
BEGIN
  -- app_user holds nothing, so a membership this role may not revoke (another role granted it) gives nothing.
  FOR r IN
    SELECT member.rolname AS name
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'app_user' AND member.rolname IN ('anon', 'authenticated')
      AND m.grantor = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    EXECUTE format('REVOKE app_user FROM %I', r.name);
  END LOOP;

  FOR r IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND NOT (tablename = 'profiles' AND policyname = 'profiles_select')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;

  FOR r IN
    SELECT c.oid::regclass AS name, c.relkind
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM PUBLIC, anon, authenticated, app_user',
      CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.name);
    EXECUTE format('GRANT ALL ON %s %s TO service_role',
      CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.name);
  END LOOP;

  FOR r IN
    SELECT p.oid::regprocedure AS name
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC, anon, authenticated, app_user', r.name);
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', r.name);
  END LOOP;
END $$;

GRANT SELECT ON TABLE public.profiles TO authenticated;

DO $$
DECLARE
  v_signature text;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'public.ensure_my_profile_exists(text, text, text, text)',
    'public.create_organization(text)',
    'public.setup_assistant_diagnostics()'
  ]
  LOOP
    IF to_regprocedure(v_signature) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_signature);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0006_function_execute_privileges') THEN
    DROP FUNCTION IF EXISTS public.get_active_org_id() RESTRICT;
  END IF;
END $$;

DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(found.what, '; ' ORDER BY found.what) INTO v_left
  FROM (
    SELECT format('%s on %s', role, c.oid::regclass) AS what
    FROM pg_class c CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'app_user']) AS role
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
      AND (has_table_privilege(role, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege(role, c.oid, 'INSERT, UPDATE, REFERENCES')
        OR (has_any_column_privilege(role, c.oid, 'SELECT') AND NOT (role = 'authenticated' AND c.relname = 'profiles')))
    UNION ALL
    SELECT format('%s on %s', role, p.oid::regprocedure)
    FROM pg_proc p CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'app_user']) AS role
    WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege(role, p.oid, 'EXECUTE')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      AND NOT (role = 'authenticated'
        AND p.proname IN ('ensure_my_profile_exists', 'create_organization', 'setup_assistant_diagnostics'))
    UNION ALL
    SELECT format('service_role cannot use %s', c.oid::regclass)
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND NOT (has_table_privilege('service_role', c.oid, 'SELECT') AND has_table_privilege('service_role', c.oid, 'INSERT')
        AND has_table_privilege('service_role', c.oid, 'UPDATE') AND has_table_privilege('service_role', c.oid, 'DELETE'))
  ) AS found;
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION '0030: the roles do not hold the expected privileges: %', v_left;
  END IF;
END $$;

INSERT INTO public.schema_migrations (version)
SELECT '0030_browser_access_through_api'
WHERE EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0006_function_execute_privileges')
ON CONFLICT (version) DO NOTHING;

COMMIT;
