-- 0037_client_retention
--
-- client_profiles.minor_records_until: for a sealed client, the last day of the year in which the
-- client turns 26. Sealing empties the birth date, and the retention period of a minor's record
-- depends on it. Clients that are not sealed have none.
--
-- Safe to run more than once. On an existing database run this file first and
-- database/setup-sql.js after it, which adds client_delete_after, clients_past_retention,
-- delete_expired_client and purge_expired_email_log. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0037', true);

ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS minor_records_until date NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0037_client_retention')
ON CONFLICT (version) DO NOTHING;

COMMIT;
