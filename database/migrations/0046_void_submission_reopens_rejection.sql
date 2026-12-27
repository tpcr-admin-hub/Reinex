-- 0046_void_submission_reopens_rejection
--
-- A line that a fund rejected, was submitted again, and whose second submission was taken back is a rejected
-- line that is open again. This opens those that were left resolved as 'resubmitted' with no submission. From
-- now on void_insurance_submission does it (setup-sql.js: run it right after this file).
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0046', true);

UPDATE public.insurance_submissions AS rejected
SET resolution = NULL, resolved_at = NULL, resolved_by = NULL
WHERE rejected.resolution = 'resubmitted' AND rejected.voided_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.insurance_submissions AS other
    WHERE other.org_id = rejected.org_id AND other.lesson_participant_id = rejected.lesson_participant_id
      AND other.id <> rejected.id AND other.voided_at IS NULL
      AND (other.rejected_at IS NULL OR other.submitted_at > rejected.submitted_at)
  );

INSERT INTO public.schema_migrations (version)
VALUES ('0046_void_submission_reopens_rejection')
ON CONFLICT (version) DO NOTHING;

COMMIT;
