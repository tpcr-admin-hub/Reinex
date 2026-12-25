-- 0042_voided_session_reports
--
-- form_submissions.voided_at and voided_by: a session report saved by mistake is voided by the office. The
-- row stays with its answers, and the reason is in metadata.void_reason. A voided report no longer
-- documents the lesson, so the unique index leaves it out and a new report can be saved in its place.
--
-- Run setup-sql.js right after this file: its functions leave voided reports out too.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0042', true);

ALTER TABLE public.form_submissions ADD COLUMN IF NOT EXISTS voided_at timestamptz NULL;
ALTER TABLE public.form_submissions ADD COLUMN IF NOT EXISTS voided_by uuid NULL;

DROP INDEX IF EXISTS public.form_submissions_report_participant_uidx;
CREATE UNIQUE INDEX form_submissions_report_participant_uidx
  ON public.form_submissions (lesson_participant_id)
  WHERE lesson_participant_id IS NOT NULL AND is_legacy = false AND voided_at IS NULL;

INSERT INTO public.schema_migrations (version)
VALUES ('0042_voided_session_reports')
ON CONFLICT (version) DO NOTHING;

COMMIT;
