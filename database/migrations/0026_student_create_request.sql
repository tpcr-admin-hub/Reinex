-- 0026_student_create_request
--
-- students.create_request_id: the id the "add student" form keeps while it is open. A repeated
-- request (a double click, a lost response) finds the student the first one created
-- (public.create_student) instead of failing or creating a second one.
--
-- Safe to run more than once. Run it before setup-sql.js, which adds the functions that create and
-- edit a student in one transaction. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0026', true);

ALTER TABLE public.students ADD COLUMN IF NOT EXISTS create_request_id uuid NULL;

CREATE UNIQUE INDEX IF NOT EXISTS students_create_request_id_uidx
  ON public.students (org_id, create_request_id)
  WHERE create_request_id IS NOT NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0026_student_create_request')
ON CONFLICT (version) DO NOTHING;

COMMIT;
