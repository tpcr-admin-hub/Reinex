-- 0043_one_off_offers
--
-- A waiting list entry says what the person asks for: a regular place (seeks_regular_slot) and offers of
-- single lessons when a place opens (accepts_one_off). Existing entries keep asking for a regular place.
-- one_off_offer_contacts: who was called about a single free place, by whom, and what they answered.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0043', true);

ALTER TABLE public.waiting_list_entries ADD COLUMN IF NOT EXISTS seeks_regular_slot boolean NOT NULL DEFAULT true;
ALTER TABLE public.waiting_list_entries ADD COLUMN IF NOT EXISTS accepts_one_off boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS waiting_list_entries_one_off_idx
  ON public.waiting_list_entries (org_id) WHERE accepts_one_off;

CREATE TABLE IF NOT EXISTS public.one_off_offer_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  waiting_list_entry_id uuid NOT NULL REFERENCES public.waiting_list_entries(id) ON DELETE CASCADE,
  instructor_employee_id uuid NOT NULL REFERENCES public."Employees"(id),
  offered_start timestamptz NOT NULL,
  outcome text NOT NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT one_off_offer_contacts_outcome_check CHECK (outcome IN ('no_answer', 'not_now', 'accepted'))
);

CREATE INDEX IF NOT EXISTS one_off_offer_contacts_start_idx
  ON public.one_off_offer_contacts (org_id, offered_start);
CREATE INDEX IF NOT EXISTS one_off_offer_contacts_entry_idx
  ON public.one_off_offer_contacts (waiting_list_entry_id);

ALTER TABLE public.one_off_offer_contacts ENABLE ROW LEVEL SECURITY;

INSERT INTO public.schema_migrations (version)
VALUES ('0043_one_off_offers')
ON CONFLICT (version) DO NOTHING;

COMMIT;
