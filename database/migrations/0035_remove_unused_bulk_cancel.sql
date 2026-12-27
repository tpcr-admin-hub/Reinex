-- 0035_remove_unused_bulk_cancel
--
-- Removes the function that cancelled a student's lessons in bulk: no screen calls it. Lessons after
-- a suspension date are removed by set_client_profile_status.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0035', true);

DO $$
DECLARE
  v_function regprocedure;
BEGIN
  FOR v_function IN
    SELECT p.oid::regprocedure
    FROM pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname = 'cancel_selected_scheduled_participants_and_reconcile_instance'
  LOOP
    EXECUTE format('DROP FUNCTION %s', v_function);
  END LOOP;
END
$$;

INSERT INTO public.schema_migrations (version)
VALUES ('0035_remove_unused_bulk_cancel')
ON CONFLICT (version) DO NOTHING;

COMMIT;
