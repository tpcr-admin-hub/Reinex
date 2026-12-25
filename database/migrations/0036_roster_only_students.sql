-- 0036_roster_only_students
--
-- list_students_roster takes p_only_student_ids: the students a signed-in instructor may see (their
-- active templates and their single lessons), so the list and the search follow the same rule as a
-- student's own page. This drops the old signature; setup-sql.js, which runs after the migrations,
-- creates the new one.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

DROP FUNCTION IF EXISTS public.list_students_roster(uuid, text, uuid, text, text[], uuid, text, text, integer, integer);

INSERT INTO public.schema_migrations (version)
VALUES ('0036_roster_only_students')
ON CONFLICT (version) DO NOTHING;

COMMIT;
