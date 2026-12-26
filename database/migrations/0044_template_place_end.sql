-- 0044_template_place_end
--
-- lesson_template_participants.valid_until: the last day a student has a place in a weekly template. It is
-- set when a client leaves the farm from a date (leave_client_from_date, in setup-sql.js: run it right after
-- this file), so the place is free from that date and the lessons before it are still created.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0044', true);

ALTER TABLE public.lesson_template_participants ADD COLUMN IF NOT EXISTS valid_until date NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0044_template_place_end')
ON CONFLICT (version) DO NOTHING;

COMMIT;
