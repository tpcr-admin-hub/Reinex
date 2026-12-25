-- 0040_remove_setup_assistant
--
-- Removes what is left of the setup screen from the days when each customer had a database of their
-- own: the function that listed which schema objects exist, and the time the check last passed.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

DROP FUNCTION IF EXISTS public.setup_assistant_diagnostics();
ALTER TABLE public.organizations DROP COLUMN IF EXISTS verified_at;

INSERT INTO public.schema_migrations (version)
VALUES ('0040_remove_setup_assistant')
ON CONFLICT (version) DO NOTHING;

COMMIT;
