-- 0038_sealed_client_records
--
-- sealed_client_records: the encrypted copy of a form, a document's details, an import row or another
-- record of a sealed client. The readable columns of the record itself are emptied in the same
-- transaction (seal_client_pii). One row for each record each time it is sealed; it is deleted with
-- the client.
--
-- Safe to run more than once. On an existing database run this file first and
-- database/setup-sql.js after it, which adds sealed_record_blank and seal_client_record. A new
-- database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0038', true);

CREATE TABLE IF NOT EXISTS public.sealed_client_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NOT NULL REFERENCES public.client_profiles(id) ON DELETE CASCADE,
  source_table text NOT NULL,
  source_id uuid NOT NULL,
  sealed text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sealed_client_records_client_idx
  ON public.sealed_client_records (org_id, client_profile_id);

ALTER TABLE public.sealed_client_records ENABLE ROW LEVEL SECURITY;

INSERT INTO public.schema_migrations (version)
VALUES ('0038_sealed_client_records')
ON CONFLICT (version) DO NOTHING;

COMMIT;
