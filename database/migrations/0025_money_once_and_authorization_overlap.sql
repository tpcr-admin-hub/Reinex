-- 0025_money_once_and_authorization_overlap
--
--   1. hmo_authorizations_active_no_overlap: a student has one active authorization per service on every
--      date. Until now only the API checked it, so two requests that arrived together both passed.
--   2. One saved row per request: a unique index on the form's key for a pay correction
--      (finance_corrections) and for a manual leave balance change (employee_leave_balance_events).
--   3. A money row is reversed once: a unique index on ledger_transactions.reverses_transaction_id.
--   4. billing_charge_facts is dropped: setup-sql.js creates it again and now returns json, not jsonb,
--      and a function's return type cannot be replaced in place. Run setup-sql.js right after this file.
--   5. An ended authorization ('completed', 'expired') covers the lessons up to its end date, so rows with
--      no end date, or with one still ahead, get one: the last lesson submitted on them, or that took one
--      of their slots before the row was last saved (the day the office ended it), whichever is later;
--      with no such lesson, their start date. The lessons they covered stay covered, and no later lesson
--      joins them. One that has not started covers nothing and becomes 'cancelled'. history_log keeps the
--      old values.
--
-- Existing rows that break rule 1, 2 or 3 stop the migration with a message that says what to
-- correct. They are not corrected here: which authorization, reversal or correction is the right one is
-- the office's decision.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0025', true);

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

DO $$
DECLARE
  v_count integer;
  v_example text;
  v_today date := (now() AT TIME ZONE 'Asia/Jerusalem')::date;
BEGIN
  UPDATE public.hmo_authorizations AS a
  SET status = CASE WHEN a.valid_from > v_today THEN 'cancelled' ELSE a.status END,
      expires_at = CASE WHEN a.valid_from > v_today THEN a.expires_at ELSE LEAST(v_today, GREATEST(
        a.valid_from,
        (
          SELECT max((li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date)
          FROM public.insurance_submissions AS sub
          JOIN public.lesson_participants AS lp ON lp.id = sub.lesson_participant_id
          JOIN public.lesson_instances AS li ON li.id = lp.lesson_instance_id
          WHERE sub.hmo_authorization_id = a.id AND sub.voided_at IS NULL
        ),
        (
          SELECT max(used.lesson_date)
          FROM (
            SELECT (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date AS lesson_date
            FROM public.lesson_participants AS lp
            JOIN public.lesson_instances AS li ON li.id = lp.lesson_instance_id
            WHERE lp.org_id = a.org_id
              AND lp.student_id = a.student_id
              AND li.service_id = a.service_id
              AND (lp.participant_status = 'attended' OR (lp.participant_status = 'scheduled' AND li.status <> 'cancelled'))
              AND (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
                BETWEEN a.valid_from AND (a.updated_at AT TIME ZONE 'Asia/Jerusalem')::date
            ORDER BY lp.participant_status = 'attended' DESC, li.datetime_start
            LIMIT GREATEST(a.authorized_lessons, 0)
          ) AS used
        )
      )) END
  WHERE a.status IN ('completed', 'expired') AND (a.expires_at IS NULL OR a.expires_at > v_today);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    RAISE NOTICE '% ended HMO authorizations had no past end date and got one', v_count;
  END IF;

  SELECT count(*), min(id::text) INTO v_count, v_example
  FROM public.hmo_authorizations
  WHERE status = 'active' AND expires_at < valid_from;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% active HMO authorizations end before they start (for example %): correct their dates or cancel them, then run this migration again',
      v_count, v_example;
  END IF;

  SELECT count(*), min(a.id::text || ' and ' || b.id::text) INTO v_count, v_example
  FROM public.hmo_authorizations AS a
  JOIN public.hmo_authorizations AS b
    ON b.org_id = a.org_id AND b.student_id = a.student_id AND b.service_id = a.service_id AND b.id > a.id
   AND b.status = 'active'
   AND daterange(a.valid_from, a.expires_at, '[]') && daterange(b.valid_from, b.expires_at, '[]')
  WHERE a.status = 'active';
  IF v_count > 0 THEN
    RAISE EXCEPTION '% pairs of active HMO authorizations of one student and service share dates (for example %): end or cancel one of each pair, then run this migration again',
      v_count, v_example;
  END IF;

  SELECT count(*), min(reverses_transaction_id) INTO v_count, v_example
  FROM (
    SELECT reverses_transaction_id::text AS reverses_transaction_id
    FROM public.ledger_transactions
    WHERE reverses_transaction_id IS NOT NULL
    GROUP BY org_id, reverses_transaction_id
    HAVING count(*) > 1
  ) AS repeated;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% ledger rows were reversed more than once (for example %): delete the extra reversals, then run this migration again',
      v_count, v_example;
  END IF;

  SELECT count(*), min(source || ' ' || idempotency_key) INTO v_count, v_example
  FROM (
    SELECT 'finance_corrections' AS source, metadata->>'idempotency_key' AS idempotency_key
    FROM public.finance_corrections
    WHERE metadata->>'idempotency_key' IS NOT NULL
    GROUP BY org_id, metadata->>'idempotency_key'
    HAVING count(*) > 1
    UNION ALL
    SELECT 'employee_leave_balance_events', metadata->>'idempotency_key'
    FROM public.employee_leave_balance_events
    WHERE metadata->>'idempotency_key' IS NOT NULL
    GROUP BY org_id, metadata->>'idempotency_key'
    HAVING count(*) > 1
  ) AS repeated;
  IF v_count > 0 THEN
    RAISE EXCEPTION '% request keys were saved more than once (for example %): delete the extra rows, then run this migration again',
      v_count, v_example;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hmo_authorizations_active_no_overlap') THEN
    ALTER TABLE public.hmo_authorizations
      ADD CONSTRAINT hmo_authorizations_active_no_overlap
      EXCLUDE USING gist (
        org_id WITH =,
        student_id WITH =,
        service_id WITH =,
        daterange(valid_from, expires_at, '[]') WITH &&
      ) WHERE (status = 'active');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS finance_corrections_idempotency_uidx
  ON public.finance_corrections (org_id, (metadata->>'idempotency_key'))
  WHERE metadata->>'idempotency_key' IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS employee_leave_balance_events_idempotency_uidx
  ON public.employee_leave_balance_events (org_id, (metadata->>'idempotency_key'))
  WHERE metadata->>'idempotency_key' IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ledger_transactions_reversal_uidx
  ON public.ledger_transactions (org_id, reverses_transaction_id)
  WHERE reverses_transaction_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.billing_charge_facts(uuid, uuid, date, date, text)')
      AND prorettype = 'jsonb'::regtype
  ) THEN
    DROP FUNCTION public.billing_charge_facts(uuid, uuid, date, date, text);
  END IF;
END $$;

INSERT INTO public.schema_migrations (version)
VALUES ('0025_money_once_and_authorization_overlap')
ON CONFLICT (version) DO NOTHING;

COMMIT;
