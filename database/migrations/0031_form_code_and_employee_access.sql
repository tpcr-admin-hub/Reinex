-- 0031_form_code_and_employee_access
--
--   1. The code of a sent form is no longer kept as text: otp_code is removed from the form routes in
--      active_routing. otp_challenges holds its hash, so the links already sent keep working.
--   2. active_routing.failed_attempts and locked_until: wrong codes are counted on the link, and too
--      many lock it. setup-sql.js adds claim_form_access, which counts and locks in one step.
--   3. An active member linked only to a disabled employee loses the membership (is_active), except an
--      admin or an owner: disabling an employee closes the access (set_employee_active, setup-sql.js).
--
-- Safe to run more than once: point 3 runs only before the file is recorded, so it does not close an
-- access that was opened later. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0031', true);

ALTER TABLE public.active_routing
  ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until timestamptz NULL;

UPDATE public.active_routing
SET routing_info = routing_info - 'otp_code'
WHERE category = 'form_submission' AND routing_info ? 'otp_code';

UPDATE public.org_memberships AS m
SET is_active = false, updated_at = now()
WHERE m.is_active
  AND m.role NOT IN ('owner', 'admin')
  AND NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '0031_form_code_and_employee_access')
  AND EXISTS (SELECT 1 FROM public."Employees" AS e WHERE e.org_id = m.org_id AND e.user_id = m.user_id AND e.is_active IS FALSE)
  AND NOT EXISTS (SELECT 1 FROM public."Employees" AS e WHERE e.org_id = m.org_id AND e.user_id = m.user_id AND e.is_active IS NOT FALSE);

INSERT INTO public.schema_migrations (version)
VALUES ('0031_form_code_and_employee_access')
ON CONFLICT (version) DO NOTHING;

COMMIT;
