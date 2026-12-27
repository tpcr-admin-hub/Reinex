-- 0045_client_safety_note
--
-- client_profiles.safety_note: what whoever gives the lesson must know about a client (an allergy, a
-- device), written by the office and shown under the client's name in the lesson window. update_student,
-- create_student and seal_client_pii in setup-sql.js use it: run it right after this file.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0045', true);

ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS safety_note text NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0045_client_safety_note')
ON CONFLICT (version) DO NOTHING;

COMMIT;
