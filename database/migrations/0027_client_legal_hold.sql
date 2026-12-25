-- 0027_client_legal_hold
--
-- client_profiles.legal_hold_at: set while a client's records are needed for a dispute or a legal
-- demand. It blocks sealing the client's details and purging the org. Existing clients have none.
--
-- Safe to run more than once. On an existing database run this file first and
-- database/setup-sql.js after it, which adds the function seal_client_pii. A new database needs
-- only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0027', true);

ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS legal_hold_at timestamptz NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0027_client_legal_hold')
ON CONFLICT (version) DO NOTHING;

COMMIT;
