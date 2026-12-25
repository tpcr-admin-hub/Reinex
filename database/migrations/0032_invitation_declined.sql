-- 0032_invitation_declined
--
-- org_invitations.status accepts 'declined': the invited person said no.
--
-- Safe to run more than once. A new database needs only setup-sql.js.

BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

SELECT set_config('reinex.actor', 'system:migration_0032', true);

ALTER TABLE public.org_invitations DROP CONSTRAINT IF EXISTS org_invitations_status_check;
ALTER TABLE public.org_invitations ADD CONSTRAINT org_invitations_status_check
  CHECK (status IN ('pending', 'accepted', 'declined', 'expired', 'revoked'));

INSERT INTO public.schema_migrations (version)
VALUES ('0032_invitation_declined')
ON CONFLICT (version) DO NOTHING;

COMMIT;
