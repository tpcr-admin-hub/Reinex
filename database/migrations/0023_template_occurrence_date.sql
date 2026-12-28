-- 0023_template_occurrence_date
--
-- The date a template put a generated lesson or break on, so a generation knows what already exists
-- also after the lesson moved or the template's time changed:
--   1. lesson_instances.template_occurrence_date. A lesson of a template gets the local date it was
--      created on (its earliest row in history_log), or its date today when history has none.
--   2. instructor_breaks.template_occurrence_date, from the break's date today.
--   3. One lesson and one break per template and date (unique indexes).
--   4. Indexes on lesson_participants.lesson_instance_id and insurance_submissions.lesson_participant_id:
--      reading lessons with their participants, and deleting a lesson or a participant, use them.
--   5. metadata.workflow of the participants loses student_billing and hmo_claim, which nothing reads
--      (0020 removed them; setup-sql.js, which runs after this file, no longer writes them).
-- When a template already has several lessons (or breaks) for one date, one gets the date: first a
-- marked or documented lesson, then one that is not cancelled, then the earliest created. The others
-- stay as they are, with no date; nothing is deleted, and a NOTICE says how many there are. README.md
-- has the query that lists them.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0023', true);

ALTER TABLE public.lesson_instances ADD COLUMN IF NOT EXISTS template_occurrence_date date NULL;
ALTER TABLE public.instructor_breaks ADD COLUMN IF NOT EXISTS template_occurrence_date date NULL;

-- history_log is created by setup-sql.js, which runs after this file: an older database has none yet.
CREATE TEMP TABLE first_history (entity_id uuid PRIMARY KEY, started_at text) ON COMMIT DROP;
DO $$
BEGIN
  IF to_regclass('public.history_log') IS NOT NULL THEN
    INSERT INTO first_history (entity_id, started_at)
    SELECT DISTINCT ON (h.entity_id) h.entity_id,
      (CASE WHEN h.operation = 'insert' THEN h.new_values ELSE h.old_values END) ->> 'datetime_start'
    FROM public.history_log AS h
    WHERE h.entity_table = 'lesson_instances'
    ORDER BY h.entity_id, h.changed_at, h.id;
  END IF;
END $$;

WITH dated AS (
  SELECT li.id, li.org_id, li.template_id, li.status, li.created_at,
    (COALESCE(fh.started_at::timestamptz, li.datetime_start) AT TIME ZONE 'Asia/Jerusalem')::date AS occurrence,
    EXISTS (
      SELECT 1 FROM public.lesson_participants AS lp
      WHERE lp.lesson_instance_id = li.id
        AND (
          lp.participant_status <> 'scheduled'
          OR EXISTS (SELECT 1 FROM public.form_submissions AS fs WHERE fs.lesson_participant_id = lp.id)
        )
    ) AS used
  FROM public.lesson_instances AS li
  LEFT JOIN first_history AS fh ON fh.entity_id = li.id
  WHERE li.template_id IS NOT NULL AND li.template_occurrence_date IS NULL
),
ranked AS (
  SELECT d.id, d.occurrence,
    row_number() OVER (
      PARTITION BY d.org_id, d.template_id, d.occurrence
      ORDER BY d.used DESC, (d.status <> 'cancelled') DESC, d.created_at, d.id
    ) AS place
  FROM dated AS d
  WHERE NOT EXISTS (
    SELECT 1 FROM public.lesson_instances AS taken
    WHERE taken.org_id = d.org_id
      AND taken.template_id = d.template_id
      AND taken.template_occurrence_date = d.occurrence
  )
)
UPDATE public.lesson_instances AS li
SET template_occurrence_date = r.occurrence
FROM ranked AS r
WHERE li.id = r.id AND r.place = 1;

WITH ranked AS (
  SELECT b.id, (b.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date AS occurrence,
    row_number() OVER (
      PARTITION BY b.org_id, b.break_template_id, (b.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
      ORDER BY b.created_at, b.id
    ) AS place
  FROM public.instructor_breaks AS b
  WHERE b.break_template_id IS NOT NULL
    AND b.template_occurrence_date IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.instructor_breaks AS taken
      WHERE taken.org_id = b.org_id
        AND taken.break_template_id = b.break_template_id
        AND taken.template_occurrence_date = (b.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
    )
)
UPDATE public.instructor_breaks AS b
SET template_occurrence_date = r.occurrence
FROM ranked AS r
WHERE b.id = r.id AND r.place = 1;

CREATE UNIQUE INDEX IF NOT EXISTS lesson_instances_template_occurrence_uidx
  ON public.lesson_instances (org_id, template_id, template_occurrence_date)
  WHERE template_occurrence_date IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS instructor_breaks_template_occurrence_uidx
  ON public.instructor_breaks (org_id, break_template_id, template_occurrence_date);

UPDATE public.lesson_participants
SET metadata = jsonb_set(metadata, '{workflow}', (metadata->'workflow') - 'student_billing' - 'hmo_claim')
WHERE jsonb_typeof(metadata->'workflow') = 'object'
  AND (metadata->'workflow') ?| ARRAY['student_billing', 'hmo_claim'];

CREATE INDEX IF NOT EXISTS lesson_participants_lesson_instance_id_idx
  ON public.lesson_participants (lesson_instance_id);
CREATE INDEX IF NOT EXISTS insurance_submissions_lesson_participant_id_idx
  ON public.insurance_submissions (lesson_participant_id);

DO $$
DECLARE
  v_lessons integer;
  v_breaks integer;
  v_templates integer;
BEGIN
  SELECT count(*) INTO v_lessons FROM public.lesson_instances
  WHERE template_id IS NOT NULL AND template_occurrence_date IS NULL;
  SELECT count(*) INTO v_breaks FROM public.instructor_breaks
  WHERE break_template_id IS NOT NULL AND template_occurrence_date IS NULL;
  SELECT count(*) INTO v_templates
  FROM public.lesson_templates AS a
  JOIN public.lesson_templates AS b
    ON b.org_id = a.org_id AND b.id > a.id AND b.is_active
   AND b.instructor_employee_id = a.instructor_employee_id
   AND b.day_of_week = a.day_of_week
   AND b.valid_from <= COALESCE(a.valid_until, DATE '9999-12-31')
   AND a.valid_from <= COALESCE(b.valid_until, DATE '9999-12-31')
   AND b.time_of_day - a.time_of_day < make_interval(mins => a.duration_minutes)
   AND a.time_of_day - b.time_of_day < make_interval(mins => b.duration_minutes)
  WHERE a.is_active;
  RAISE NOTICE '0023: % extra lessons and % extra breaks share a template and a date; % pairs of active templates overlap.',
    v_lessons, v_breaks, v_templates;
END $$;

INSERT INTO public.schema_migrations (version)
VALUES ('0023_template_occurrence_date')
ON CONFLICT (version) DO NOTHING;

COMMIT;
