-- 0041_employee_end_date
--
-- Employees.end_date: the last day of work. A monthly salary is paid for the working days up to it, so
-- the month in which an employee leaves is paid in part. Disabling an employee fills it with the day,
-- and enabling clears it (set_employee_active, in setup-sql.js: run it right after this file).
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0041', true);

ALTER TABLE public."Employees" ADD COLUMN IF NOT EXISTS end_date date;

INSERT INTO public.schema_migrations (version)
VALUES ('0041_employee_end_date')
ON CONFLICT (version) DO NOTHING;

COMMIT;
