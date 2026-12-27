-- 0039_import_workspace_status
--
-- The status of the import workspaces that already have imported rows, set by their rows:
-- 'partially_committed' while a row is still open, 'committed' when all are imported or skipped.
-- database/setup-sql.js adds the triggers that keep it so.
--
-- Safe to run more than once. On an existing database run this file first and
-- database/setup-sql.js after it. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0039', true);

UPDATE public.import_workspaces AS w
SET status = CASE WHEN c.open_rows THEN 'partially_committed' ELSE 'committed' END
FROM (
  SELECT ic.workspace_id, bool_or(ic.status NOT IN ('committed', 'skipped')) AS open_rows
  FROM public.import_candidates AS ic
  GROUP BY ic.workspace_id
  HAVING bool_or(ic.status = 'committed')
) AS c
WHERE c.workspace_id = w.id
  AND w.status NOT IN ('archived', 'cancelled')
  AND w.status IS DISTINCT FROM CASE WHEN c.open_rows THEN 'partially_committed' ELSE 'committed' END;

INSERT INTO public.schema_migrations (version)
VALUES ('0039_import_workspace_status')
ON CONFLICT (version) DO NOTHING;

COMMIT;
