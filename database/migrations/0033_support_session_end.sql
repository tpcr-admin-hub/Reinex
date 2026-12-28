-- 0033_support_session_end
--
-- impersonation_sessions.auth_session_id: the sign-in session the server opened for a support session,
-- so ending or expiring the support session also ends that sign-in. Run it before setup-sql.js, which
-- adds the functions that use it.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0033', true);

ALTER TABLE public.impersonation_sessions ADD COLUMN IF NOT EXISTS auth_session_id uuid NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0033_support_session_end')
ON CONFLICT (version) DO NOTHING;

COMMIT;
