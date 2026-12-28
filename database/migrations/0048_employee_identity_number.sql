-- 0048_employee_identity_number
--
-- "Employees".identity_number: the identity number gets a field of its own. Until now one field,
-- employee_id, held either the farm's number of the employee or the identity number.
--   1. An employee_id that is a valid identity number (nine digits, right check digit) is copied to the new
--      field. It also stays where it was: the farm may use it as the employee's number.
--   2. An employee_id that is an account id (a card that was made from a member) becomes the next free
--      number of the org.
-- assign_employee_number in setup-sql.js gives the number of a new employee: run it right after this file.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0048', true);

ALTER TABLE public."Employees" ADD COLUMN IF NOT EXISTS identity_number text;

DO $$
DECLARE
  v_copied int;
  v_numbered int;
BEGIN
  UPDATE public."Employees" AS e
  SET identity_number = e.employee_id
  WHERE e.identity_number IS NULL
    AND e.employee_id ~ '^[0-9]{9}$'
    AND (
      SELECT sum(CASE WHEN step.value > 9 THEN step.value - 9 ELSE step.value END) % 10 = 0
      FROM generate_series(1, 9) AS place(n)
      CROSS JOIN LATERAL (SELECT substr(e.employee_id, place.n, 1)::int * (2 - place.n % 2) AS value) AS step
    );
  GET DIAGNOSTICS v_copied = ROW_COUNT;

  UPDATE public."Employees" AS e
  SET employee_id = numbered.next_number::text
  FROM (
    SELECT card.id,
      COALESCE((
        SELECT max(other.employee_id::int) FROM public."Employees" AS other
        WHERE other.org_id = card.org_id AND other.employee_id ~ '^[0-9]{1,6}$'
      ), 0) + row_number() OVER (PARTITION BY card.org_id ORDER BY card.first_name, card.id) AS next_number
    FROM public."Employees" AS card
    WHERE card.employee_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) AS numbered
  WHERE e.id = numbered.id;
  GET DIAGNOSTICS v_numbered = ROW_COUNT;

  RAISE NOTICE '0048: identity numbers copied: %, account ids replaced by a number: %', v_copied, v_numbered;
END $$;

INSERT INTO public.schema_migrations (version)
VALUES ('0048_employee_identity_number')
ON CONFLICT (version) DO NOTHING;

COMMIT;
