-- 0024_lesson_creation_and_waiver_pay
--
--   1. lesson_instances.idempotency_key with a unique index per org: a repeated create request gets the
--      lesson the first one created (create_lesson_with_participants in setup-sql.js).
--   2. A waived absence ("ביטול גבייה") now pays its instructor when the stored answer is
--      'compensated' (docs/product/payroll.md PD20). Until now it paid nothing whatever was stored, so
--      the waived absences that hold 'compensated' get 'not_compensated', once: past pay stays as it is.
--      A waived absence with no stored answer still pays nothing and is not touched.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0024', true);

ALTER TABLE public.lesson_instances
  ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS lesson_instances_idempotency_uidx
  ON public.lesson_instances (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

UPDATE public.lesson_participants
SET metadata = jsonb_set(metadata, '{workflow,instructor_compensation,decision}', '"not_compensated"'::jsonb)
WHERE charge_waived_at IS NOT NULL
  AND participant_status IN ('no_show', 'cancelled_student', 'cancelled_clinic')
  AND metadata #>> '{workflow,instructor_compensation,decision}' = 'compensated'
  AND NOT EXISTS (
    SELECT 1 FROM public.schema_migrations WHERE version = '0024_lesson_creation_and_waiver_pay'
  );

INSERT INTO public.schema_migrations (version)
VALUES ('0024_lesson_creation_and_waiver_pay')
ON CONFLICT (version) DO NOTHING;

COMMIT;
