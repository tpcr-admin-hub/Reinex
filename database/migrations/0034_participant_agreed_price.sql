-- 0034_participant_agreed_price
--
-- lesson_participants.agreed_price_agorot: the price typed for a one-time customer's lesson, in agorot.
-- It belongs to that lesson, so it does not reach the customer's other lessons and stays when the lesson
-- moves. The dated personal prices already in client_settings_history stay as they are.
--
-- create_lesson_with_participants loses its price parameter, so the old function is dropped here. Run
-- setup-sql.js right after this file: it creates the new one, and the API cannot create lessons before it.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0034', true);

ALTER TABLE public.lesson_participants ADD COLUMN IF NOT EXISTS agreed_price_agorot integer NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lesson_participants_agreed_price_check') THEN
    ALTER TABLE public.lesson_participants
      ADD CONSTRAINT lesson_participants_agreed_price_check CHECK (agreed_price_agorot >= 0);
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.create_lesson_with_participants(uuid, jsonb, jsonb, text, uuid[], jsonb, uuid);

INSERT INTO public.schema_migrations (version)
VALUES ('0034_participant_agreed_price')
ON CONFLICT (version) DO NOTHING;

COMMIT;
