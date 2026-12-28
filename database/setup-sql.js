export const SETUP_SQL_SCRIPT = String.raw`-- =================================================================
-- Reinex Tenant Database Setup Script (SSOT)
-- Current requirements: docs/product/. The original PRD (v1.0) is kept as history in
-- docs/archive/Reinex-PRD.md; where they differ, docs/product/ and the domain rules win.
-- =================================================================
--
-- This script implements the Reinex domain, first described in the PRD:
-- 1. Lessons & Scheduling (Templates, Instances, Overrides, Participants)
-- 2. Client Profiles, Students & Guardians
--    - client_profiles is the canonical human/customer root
--    - students is an operational overlay for enrolled/ongoing customers
--    - client_guardians is the canonical guardian linkage table
-- 3. Forms, Submissions, OTP & Routing
--    - form_submissions, otp_challenges, and waiting_list_entries root to client_profile_id
-- 4. Commitments & Consumption (prepaid packages, HMO support; student-only in this phase)
-- 5. Waiting List (with priority, preferences, conflict detection)
-- 6. Instructors, Payroll, Attendance & Leave (Employees, Services, RateHistory, LessonEarnings, Attendance, Leave, Finance Corrections)
-- 7. Settings (cross-feature configuration)
-- 8. Documents (polymorphic file storage)
--
-- Design Notes:
-- - Tenant schema is "public" (product-agnostic, no tuttiud references).
-- - Idempotent DDL: CREATE TABLE/COLUMN IF NOT EXISTS, INSERT...ON CONFLICT DO NOTHING.
-- - Supports weekly generation engine with template versioning and undo capability.
-- - Supports partial attendance (group lessons) via lesson_participants rooted to client_profile_id with optional student_id.
-- - Supports service-per-student pricing overrides and HMO-specific rules via metadata.
-- - RLS enabled on all tables. The browser roles have no access to them: see "Browser role access" at the end.
--
-- Patch Notes (2026-05-04):
-- - [PRIVACY] Added privacy_status column to students and client_profiles.
--   Values: 'active' (default) | 'anonymized'. Idempotent; uses IF NOT EXISTS guard.
--   Indexes added on (org_id, privacy_status) for fast compliance queries.
--
-- Patch Notes (2026-04-09):
-- - [AGOROT MIGRATION] Converted ALL currency/money columns from numeric to integer (agorot).
--   1 shekel = 100 agorot. Financial values stored as integers (e.g. ₪10.50 = 1050 agorot).
--   Affected: Services (default_customer_charge_amount; now service_price_history), RateHistory (rate),
--   finance_corrections (amount),
--   lesson_templates (price_override), lesson_participants (price_charged),
--   hmo_provider_tracks (the amounts; now hmo_track_price_history),
--   hmo_authorizations (covered_customer_charge_amount, covered_insurer_claim_amount, post_coverage_policy),
--   commitments (total_amount, default_charge_amount),
--   ledger_transactions (amount).
--   Non-currency numerics (annual_leave_days, balance_days_delta, pay_fraction,
--   quantity_days) remain as numeric. get_student_remaining_balance() -> bigint.
-- - [SCHEMA] ledger_transactions usage_type DEBIT enum extended: +transfer_debit, +refund.
-- - [RPC] create_commitment_transfer_atomic() — fixes Issue #1 (broken transfer rollback).
-- - [RPC] ensure_hmo_authorization_and_link_commitment() — fixes Issue #2 (non-atomic HMO link).
-- - [RPC] batch_sync_lesson_ledger_entries() — fixes Issue #4 (non-transactional billing sync).
-- - [NOTE] commitments_hmo_authorization_id_uidx already prevents duplicate HMO commitments
--   (Issue #3). Unique constraint on hmo_authorization_id confirmed sufficient.
-- - Safety guardrail exception: column type changes above explicitly approved by project owner.
--
-- Patch Notes (2026-04-07):
-- - Refactored person identity to client_profiles as the canonical root entity
-- - Reduced students to an operational overlay linked by client_profile_id
-- - Replaced student_guardians with client_guardians and migrated links during setup
-- - Rooted waiting_list_entries, form_submissions, otp_challenges, and lesson_participants to client_profile_id
-- - Removed mirrored person/lifecycle columns from students after backfill
-- - Removed client-profile -> students mirror sync triggers after migration
-- - Kept recurring templates / commitments / HMO / current billing student-only in this phase
--
-- Historical Patch Notes (2025-12-15):
-- - Removed Documents.entity_type CHECK constraint (validation in UI layer)
-- - Removed redundant ALTER TABLE ADD COLUMN id statements (id already in CREATE TABLE)
-- - Added lesson_instances.applied_override_id for override traceability
-- - Added operational columns to lesson_participants (attendance/documentation tracking)
-- - Added version/published_at/archived_at to forms for lifecycle management
-- - Added submitted_by_guardian_id/source/locked_at to form_submissions
-- - Added expires_at index to otp_challenges
-- - Fixed RLS policy generation to handle quoted table names (Employees, Services, etc)
--
-- Principle — Lesson Overrides (LOCKED):
-- - Use a single explicit table: public.lesson_template_overrides as the SSOT for template-level, date-specific overrides (cancel/modify).
-- - lesson_instances.applied_override_id MUST reference lesson_template_overrides when an override is applied.
-- - Do NOT replace overrides with lesson_instances.metadata or scattered columns.
-- - Instance-level audit fields may exist for UI visibility, but they do NOT replace lesson_template_overrides.
--
-- Safety Guardrails (SSOT authoring):
-- - Do NOT drop/remove any table (especially lesson_template_overrides) unless explicitly approved.
-- - Do NOT drop columns, rename columns, change column types, or remove SSOT constraints/policies.
-- - Do NOT “simplify” by moving SSOT data into metadata JSON.
-- - Destructive changes are forbidden unless the user explicitly types: "ALLOW DESTRUCTIVE CHANGES".
-- =================================================================

-- Every tracked change this script makes (its data normalisations) is recorded in history_log as
-- the system's: see public.history_log.
SELECT set_config('reinex.actor', 'system:setup_sql', false);

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
-- uuid equality inside an exclusion constraint (hmo_authorizations_active_no_overlap).
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

-- =================================================================
-- Roles and Users (Create before policies reference them)
-- =================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user;
  END IF;
END
$$;

-- What this script (or anyone signed in as the same role) creates from here on starts closed to the
-- browser roles and open to the API's service role. The browser reads and writes data only through the
-- API; the exceptions are in database/table-privileges.js and database/function-privileges.js.
-- The function default of PUBLIC is global, so it is revoked without a schema.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, app_user;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;

-- =================================================================
-- Control / Platform Tables (Shared across all tenants)
-- =================================================================

-- -----------------------------------------------------------------
-- public.organizations (merged with org_settings)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  -- Merged from org_settings
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  logo_url text NULL,
  storage_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  storage_grace_ends_at timestamptz NULL,
  backup_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- General
  policy_links jsonb NULL,
  legal_settings jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL
);


CREATE INDEX IF NOT EXISTS organizations_slug_idx
  ON public.organizations (slug);

CREATE INDEX IF NOT EXISTS organizations_created_by_idx
  ON public.organizations (created_by);

-- -----------------------------------------------------------------
-- public.profiles (linked to auth.users)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  first_name text NULL,
  last_name text NULL,
  identity_number text NULL,
  avatar_url text NULL,
  phone text NULL,
  locale text NOT NULL DEFAULT 'he',
  setup_completed_at timestamptz NULL,
  account_status text NOT NULL DEFAULT 'active',
  deactivated_at timestamptz NULL,
  is_system_admin boolean NOT NULL DEFAULT false,
  can_create_organizations boolean NOT NULL DEFAULT false,
  max_owned_organizations integer NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT profiles_account_status_check CHECK (account_status IN ('active', 'disabled')),
  CONSTRAINT profiles_max_owned_organizations_non_negative_check CHECK (
    max_owned_organizations IS NULL OR max_owned_organizations >= 0
  )
);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS first_name text NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_name text NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS identity_number text NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS can_create_organizations boolean NOT NULL DEFAULT false;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_system_admin boolean NOT NULL DEFAULT false;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS max_owned_organizations integer NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS setup_completed_at timestamptz NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS account_status text NOT NULL DEFAULT 'active';

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz NULL;

UPDATE public.profiles
SET account_status = 'active'
WHERE account_status IS NULL OR btrim(account_status) = '';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'profiles'
      AND column_name = 'full_name'
  ) THEN
    UPDATE public.profiles
    SET
      first_name = COALESCE(first_name, NULLIF(split_part(btrim(full_name), ' ', 1), '')),
      last_name = COALESCE(
        last_name,
        NULLIF(
          btrim(
            regexp_replace(
              btrim(full_name),
              '^\S+\s*',
              ''
            )
          ),
          ''
        )
      )
    WHERE full_name IS NOT NULL
      AND btrim(full_name) <> '';
  END IF;
EXCEPTION
  WHEN undefined_column THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_account_status_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_account_status_check
      CHECK (account_status IN ('active', 'disabled'));
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_max_owned_organizations_non_negative_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_max_owned_organizations_non_negative_check
      CHECK (max_owned_organizations IS NULL OR max_owned_organizations >= 0);
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'profiles'
      AND column_name = 'full_name'
  ) THEN
    ALTER TABLE public.profiles DROP COLUMN full_name;
  END IF;
EXCEPTION
  WHEN undefined_column THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS profiles_identity_number_unique_idx
  ON public.profiles (identity_number)
  WHERE identity_number IS NOT NULL AND identity_number <> '';


-- -----------------------------------------------------------------
-- public.org_memberships
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.org_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'office', 'instructor', 'member')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);


CREATE UNIQUE INDEX IF NOT EXISTS org_memberships_org_user_uidx
  ON public.org_memberships (org_id, user_id);

CREATE INDEX IF NOT EXISTS org_memberships_user_idx
  ON public.org_memberships (user_id);

-- -----------------------------------------------------------------
-- public.org_invitations
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.org_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'office', 'instructor', 'member')),
  invited_by uuid NOT NULL REFERENCES auth.users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'expired', 'revoked')),
  token text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);


CREATE INDEX IF NOT EXISTS org_invitations_org_idx
  ON public.org_invitations (org_id, status);

CREATE INDEX IF NOT EXISTS org_invitations_email_idx
  ON public.org_invitations (email, status);

-- -----------------------------------------------------------------
-- public.permission_registry (reference data, not org-scoped)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.permission_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  permission_key text NOT NULL UNIQUE,
  display_name_en text NOT NULL,
  display_name_he text NOT NULL,
  description_en text NULL,
  description_he text NULL,
  default_value jsonb NOT NULL DEFAULT 'false'::jsonb,
  category text NOT NULL,
  requires_approval boolean NOT NULL DEFAULT true,
  description text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS display_name_en text;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS display_name_he text;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS description_en text;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS description_he text;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS default_value jsonb;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS requires_approval boolean;

ALTER TABLE public.permission_registry
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'permission_registry'
      AND column_name = 'default_value'
      AND data_type <> 'jsonb'
  ) THEN
    ALTER TABLE public.permission_registry ALTER COLUMN default_value DROP DEFAULT;
    ALTER TABLE public.permission_registry ALTER COLUMN default_value TYPE jsonb USING to_jsonb(default_value);
  END IF;
END;
$$;

UPDATE public.permission_registry
SET
  display_name_en = COALESCE(NULLIF(display_name_en, ''), permission_key),
  display_name_he = COALESCE(NULLIF(display_name_he, ''), permission_key),
  default_value = COALESCE(default_value, 'false'::jsonb),
  category = COALESCE(NULLIF(category, ''), 'features'),
  requires_approval = COALESCE(requires_approval, true),
  updated_at = COALESCE(updated_at, NOW());

ALTER TABLE public.permission_registry
  ALTER COLUMN display_name_en SET NOT NULL,
  ALTER COLUMN display_name_he SET NOT NULL,
  ALTER COLUMN default_value SET DEFAULT 'false'::jsonb,
  ALTER COLUMN default_value SET NOT NULL,
  ALTER COLUMN category SET NOT NULL,
  ALTER COLUMN requires_approval SET DEFAULT true,
  ALTER COLUMN requires_approval SET NOT NULL,
  ALTER COLUMN updated_at SET DEFAULT now(),
  ALTER COLUMN updated_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS permission_registry_category_idx
  ON public.permission_registry (category);


-- -----------------------------------------------------------------
-- public.active_routing
-- Generic routing records for active-org context and anonymous invite/OTP flows.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.active_routing (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'active_org',
  routing_info jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata jsonb NULL,
  -- Wrong codes typed for a form link, and until when the link is locked (claim_form_access).
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  ALTER TABLE public.active_routing
    ADD COLUMN IF NOT EXISTS id uuid,
    ADD COLUMN IF NOT EXISTS category text,
    ADD COLUMN IF NOT EXISTS routing_info jsonb,
    ADD COLUMN IF NOT EXISTS expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS created_by uuid,
    ADD COLUMN IF NOT EXISTS metadata jsonb,
    ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS locked_until timestamptz,
    ADD COLUMN IF NOT EXISTS created_at timestamptz,
    ADD COLUMN IF NOT EXISTS updated_at timestamptz,
    ADD COLUMN IF NOT EXISTS user_id uuid;
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.active_routing
    ALTER COLUMN id SET DEFAULT gen_random_uuid(),
    ALTER COLUMN category SET DEFAULT 'active_org',
    ALTER COLUMN routing_info SET DEFAULT '{}'::jsonb,
    ALTER COLUMN created_at SET DEFAULT now(),
    ALTER COLUMN updated_at SET DEFAULT now();
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

DO $$
BEGIN
  UPDATE public.active_routing
  SET id = gen_random_uuid()
  WHERE id IS NULL;

  UPDATE public.active_routing
  SET category = 'active_org'
  WHERE category IS NULL OR btrim(category) = '';

  UPDATE public.active_routing
  SET routing_info = '{}'::jsonb
  WHERE routing_info IS NULL;

  UPDATE public.active_routing
  SET created_at = COALESCE(created_at, updated_at, now()),
      updated_at = COALESCE(updated_at, created_at, now());
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

DO $$
DECLARE
  pk_name text;
  pk_columns text[];
BEGIN
  SELECT con.conname, array_agg(att.attname ORDER BY att.attnum)
  INTO pk_name, pk_columns
  FROM pg_constraint con
  JOIN pg_attribute att
    ON att.attrelid = con.conrelid
   AND att.attnum = ANY(con.conkey)
  WHERE con.conrelid = 'public.active_routing'::regclass
    AND con.contype = 'p'
  GROUP BY con.conname;

  IF pk_name IS NOT NULL AND pk_columns <> ARRAY['id'] THEN
    EXECUTE format('ALTER TABLE public.active_routing DROP CONSTRAINT %I', pk_name);
  END IF;

  ALTER TABLE public.active_routing
    ALTER COLUMN user_id DROP NOT NULL,
    ALTER COLUMN id SET NOT NULL,
    ALTER COLUMN category SET NOT NULL,
    ALTER COLUMN routing_info SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL,
    ALTER COLUMN updated_at SET NOT NULL;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.active_routing'::regclass
      AND contype = 'p'
  ) THEN
    ALTER TABLE public.active_routing
      ADD CONSTRAINT active_routing_pkey PRIMARY KEY (id);
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS active_routing_org_idx
  ON public.active_routing (org_id);

CREATE INDEX IF NOT EXISTS active_routing_category_expires_idx
  ON public.active_routing (category, expires_at);

CREATE INDEX IF NOT EXISTS active_routing_routing_info_gin_idx
  ON public.active_routing USING GIN (routing_info);

CREATE UNIQUE INDEX IF NOT EXISTS active_routing_active_org_user_uidx
  ON public.active_routing (user_id)
  WHERE user_id IS NOT NULL AND category = 'active_org' AND expires_at IS NULL;

-- -----------------------------------------------------------------
-- public.schema_migrations
-- -----------------------------------------------------------------
-- One row per file in migrations/ that was applied to this database. This script is the snapshot
-- of the schema as it should be; one-time changes to an existing database (dropping a table or a
-- column, moving data) live in migrations/ and record themselves here.

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now(),
  checksum text NULL
);

-- The SHA-256 of the file, written by scripts/migrate.js; null for a file that was run by hand.
ALTER TABLE public.schema_migrations
  ADD COLUMN IF NOT EXISTS checksum text;

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------
-- public.audit_log (unified: replaces both control audit_log and
-- tenant tenant_audit_log)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  actor_user_id uuid NULL,
  actor_email text NULL,
  actor_role text NULL,
  correlation_id uuid NULL,
  event_type text NOT NULL,
  action_category text NULL,
  retention_category text NOT NULL DEFAULT 'standard',
  resource_type text NULL,
  resource_id text NULL,
  before_state jsonb NULL,
  after_state jsonb NULL,
  details jsonb NULL,
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NULL,
  CONSTRAINT audit_log_retention_category_check CHECK (retention_category IN ('critical', 'standard', 'diagnostic'))
);


CREATE INDEX IF NOT EXISTS audit_log_org_idx
  ON public.audit_log (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_log_resource_idx
  ON public.audit_log (resource_type, resource_id);

CREATE INDEX IF NOT EXISTS audit_log_expiry_idx
  ON public.audit_log (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS audit_log_event_type_idx
  ON public.audit_log (event_type, created_at DESC);

-- -----------------------------------------------------------------
-- public.impersonation_sessions
-- Tracks every admin "log in as user" session for audit + live revoke.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.impersonation_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id uuid NOT NULL,
  admin_email text NOT NULL,
  target_user_id uuid NOT NULL,
  target_email text NOT NULL,
  target_org_id uuid NULL REFERENCES public.organizations(id) ON DELETE SET NULL,
  target_org_name text NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz NULL,
  expires_at timestamptz NOT NULL,
  ended_reason text NULL,
  ended_by_user_id uuid NULL,
  ip inet NULL,
  user_agent text NULL,
  audit_event_id uuid NULL REFERENCES public.audit_log(id) ON DELETE SET NULL,
  -- The sign-in session (auth.sessions) the server opened as the target user.
  auth_session_id uuid NULL,
  CONSTRAINT impersonation_sessions_reason_length CHECK (char_length(reason) >= 3),
  CONSTRAINT impersonation_sessions_status_check CHECK (status IN ('active', 'ended', 'expired', 'revoked'))
);


CREATE INDEX IF NOT EXISTS impersonation_sessions_admin_idx
  ON public.impersonation_sessions (admin_user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS impersonation_sessions_target_idx
  ON public.impersonation_sessions (target_user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS impersonation_sessions_active_idx
  ON public.impersonation_sessions (status, started_at DESC)
  WHERE status = 'active';

ALTER TABLE public.impersonation_sessions ENABLE ROW LEVEL SECURITY;

-- Ties a support session to the sign-in the server opened for it, which cannot be renewed after
-- expires_at. False when the sign-in is not a live one of the target user.
CREATE OR REPLACE FUNCTION public.bind_impersonation_session(p_session_id uuid, p_auth_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE auth.sessions AS s
  SET not_after = i.expires_at
  FROM public.impersonation_sessions AS i
  WHERE i.id = p_session_id
    AND i.status = 'active'
    AND s.id = p_auth_session_id
    AND s.user_id = i.target_user_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.impersonation_sessions SET auth_session_id = p_auth_session_id WHERE id = p_session_id;
  RETURN true;
END;
$$;

-- Ends an active support session and its sign-in together: the target's token stops working at once,
-- because every request checks that its sign-in exists. False when the session was not active.
CREATE OR REPLACE FUNCTION public.end_impersonation_session(p_session_id uuid, p_status text, p_reason text, p_ended_by uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_auth_session_id uuid;
BEGIN
  UPDATE public.impersonation_sessions
  SET status = p_status, ended_at = now(), ended_reason = p_reason, ended_by_user_id = p_ended_by
  WHERE id = p_session_id AND status = 'active'
  RETURNING auth_session_id INTO v_auth_session_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  DELETE FROM auth.sessions WHERE id = v_auth_session_id;
  RETURN true;
END;
$$;

-- Ends every support session whose time is over. Returns how many.
CREATE OR REPLACE FUNCTION public.expire_impersonation_sessions()
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*) FILTER (WHERE public.end_impersonation_session(i.id, 'expired', 'expired', NULL))::integer
  FROM public.impersonation_sessions AS i
  WHERE i.status = 'active' AND i.expires_at <= now();
$$;

-- -----------------------------------------------------------------
-- public.admin_data
-- Shared key-value store for admin-console modules that previously
-- used localStorage (Incidents, Knowledge Base, Future Ideas,
-- Compliance Requests). Replaces per-browser storage with cross-admin
-- persistence. Only accessible via the service_role key; RLS blocks
-- all authenticated-user access.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.admin_data (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  module      text        NOT NULL,
  record_id   text        NOT NULL,
  data        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_by  uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_data_module_record_uidx
  ON public.admin_data (module, record_id);

CREATE INDEX IF NOT EXISTS admin_data_module_created_idx
  ON public.admin_data (module, created_at DESC);

ALTER TABLE public.admin_data ENABLE ROW LEVEL SECURITY;

-- No policies: like every table, access is service_role
-- only. Any non-service-role attempt gets a hard "permission denied" error
-- before RLS even runs, which is the intended security boundary.

-- -----------------------------------------------------------------
-- public.error_events
-- Operational support/debug log for frontend-safe error responses.
-- Written by service_role only; read through system-admin-error-events.
-- Raw provider/DB/stack details live here, never in user responses.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.error_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  support_code    text        NOT NULL UNIQUE,
  status          integer     NOT NULL,
  public_message  text        NOT NULL,
  route           text        NULL,
  method          text        NULL,
  org_id          uuid        NULL REFERENCES public.organizations(id) ON DELETE SET NULL,
  actor_user_id   uuid        NULL,
  severity        text        NOT NULL DEFAULT 'error',
  request_context jsonb       NOT NULL DEFAULT '{}'::jsonb,
  internal_error  jsonb       NOT NULL DEFAULT '{}'::jsonb,
  metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  CONSTRAINT error_events_status_check CHECK (status >= 400 AND status <= 599),
  CONSTRAINT error_events_severity_check CHECK (severity IN ('info', 'warning', 'error', 'critical'))
);

CREATE INDEX IF NOT EXISTS error_events_created_idx
  ON public.error_events (created_at DESC);

CREATE INDEX IF NOT EXISTS error_events_expires_idx
  ON public.error_events (expires_at);

CREATE INDEX IF NOT EXISTS error_events_status_idx
  ON public.error_events (status, created_at DESC);

CREATE INDEX IF NOT EXISTS error_events_org_idx
  ON public.error_events (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS error_events_route_idx
  ON public.error_events (route, created_at DESC);

ALTER TABLE public.error_events ENABLE ROW LEVEL SECURITY;

-- Service role only, like every table.

-- -----------------------------------------------------------------
-- public.email_log
-- Immutable log of every outbound Brevo email sent by the platform.
-- Written by service_role only; accessible via system-admin-email-log
-- endpoint. Service role only.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.email_log (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email_type    text        NOT NULL,
  to_email      text        NOT NULL,
  subject       text        NULL,
  status        text        NOT NULL DEFAULT 'sent',
  error_message text        NULL,
  org_id        uuid        NULL,
  actor_user_id uuid        NULL,
  metadata      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  sent_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_log_status_check CHECK (status IN ('sent', 'failed'))
);

CREATE INDEX IF NOT EXISTS email_log_sent_at_idx
  ON public.email_log (sent_at DESC);

CREATE INDEX IF NOT EXISTS email_log_email_type_idx
  ON public.email_log (email_type, sent_at DESC);

CREATE INDEX IF NOT EXISTS email_log_to_email_idx
  ON public.email_log (to_email, sent_at DESC);

ALTER TABLE public.email_log ENABLE ROW LEVEL SECURITY;

-- Service role only, like every table.

-- -----------------------------------------------------------------
-- Control RPCs
-- -----------------------------------------------------------------

DROP FUNCTION IF EXISTS public.ensure_my_profile_exists(text, text);

CREATE OR REPLACE FUNCTION public.ensure_my_profile_exists(
  p_full_name text DEFAULT NULL,
  p_locale text DEFAULT NULL,
  p_first_name text DEFAULT NULL,
  p_last_name text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
  v_profile_id uuid;
  v_locale text;
  v_first_name text;
  v_last_name text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'unauthenticated';
  END IF;

  v_locale := lower(NULLIF(btrim(COALESCE(p_locale, '')), ''));
  IF v_locale IS NULL THEN
    v_locale := 'he';
  END IF;

  v_first_name := NULLIF(btrim(COALESCE(p_first_name, '')), '');
  v_last_name := NULLIF(btrim(COALESCE(p_last_name, '')), '');

  IF v_first_name IS NULL AND NULLIF(btrim(COALESCE(p_full_name, '')), '') IS NOT NULL THEN
    v_first_name := NULLIF(split_part(btrim(p_full_name), ' ', 1), '');
  END IF;

  IF v_last_name IS NULL AND NULLIF(btrim(COALESCE(p_full_name, '')), '') IS NOT NULL THEN
    v_last_name := NULLIF(
      btrim(
        regexp_replace(
          btrim(p_full_name),
          '^\S+\s*',
          ''
        )
      ),
      ''
    );
  END IF;

  INSERT INTO public.profiles (id, first_name, last_name, locale, updated_at)
  VALUES (v_user_id, v_first_name, v_last_name, v_locale, now())
  ON CONFLICT (id) DO UPDATE
  SET
    first_name = COALESCE(public.profiles.first_name, EXCLUDED.first_name),
    last_name = COALESCE(public.profiles.last_name, EXCLUDED.last_name),
    locale = COALESCE(public.profiles.locale, EXCLUDED.locale),
    updated_at = now();

  SELECT p.id
    INTO v_profile_id
  FROM public.profiles p
  WHERE p.id = v_user_id;

  RETURN v_profile_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_organization(p_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id uuid;
  v_base_slug text;
  v_slug text;
  v_try int := 0;
  v_is_system_admin boolean := false;
  v_can_create_organizations boolean := false;
  v_max_owned_organizations integer := NULL;
  v_owned_organizations integer := 0;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'unauthenticated';
  END IF;

  PERFORM public.ensure_my_profile_exists(NULL, NULL);

  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'invalid_organization_name';
  END IF;

  SELECT
    p.is_system_admin,
    COALESCE(p.can_create_organizations, false),
    p.max_owned_organizations
  INTO
    v_is_system_admin,
    v_can_create_organizations,
    v_max_owned_organizations
  FROM public.profiles p
  WHERE p.id = auth.uid();

  IF NOT COALESCE(v_is_system_admin, false) AND NOT COALESCE(v_can_create_organizations, false) THEN
    RAISE EXCEPTION 'not_authorized_to_create_organization';
  END IF;

  IF v_max_owned_organizations IS NOT NULL THEN
    SELECT COUNT(*)::integer
      INTO v_owned_organizations
    FROM public.org_memberships om
    WHERE om.user_id = auth.uid()
      AND om.role = 'owner'
      AND om.is_active = true;

    IF v_owned_organizations >= v_max_owned_organizations THEN
      RAISE EXCEPTION 'organization_quota_exceeded';
    END IF;
  END IF;

  v_base_slug := regexp_replace(lower(btrim(p_name)), '[^a-z0-9]+', '-', 'g');
  v_base_slug := regexp_replace(v_base_slug, '(^-+|-+$)', '', 'g');
  IF v_base_slug = '' THEN
    v_base_slug := 'org';
  END IF;

  v_slug := v_base_slug;

  LOOP
    BEGIN
      INSERT INTO public.organizations (name, slug, created_by)
      VALUES (btrim(p_name), v_slug, auth.uid())
      RETURNING id INTO v_org_id;
      EXIT;
    EXCEPTION
      WHEN unique_violation THEN
        v_try := v_try + 1;
        IF v_try > 10 THEN
          RAISE;
        END IF;
        v_slug := left(v_base_slug, 50) || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);
    END;
  END LOOP;

  INSERT INTO public.org_memberships (org_id, user_id, role)
  VALUES (v_org_id, auth.uid(), 'owner')
  ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role;

  RETURN v_org_id;
END;
$$;

-- =================================================================
-- Tenant Public Domain Tables (Product-Agnostic)
-- =================================================================

-- -----------------------------------------------------------------
-- public.students (operational overlay)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid,
  notes_internal text NULL,
  medical_provider text NULL,
  medical_flags jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  -- The id the create form keeps while it is open: a repeated request finds this student (create_student).
  create_request_id uuid NULL
);


DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'students'
      AND column_name = 'first_name'
  ) THEN
    ALTER TABLE public.students ALTER COLUMN first_name DROP NOT NULL;
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'students'
      AND column_name = 'last_name'
  ) THEN
    ALTER TABLE public.students ALTER COLUMN last_name DROP NOT NULL;
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

-- -----------------------------------------------------------------
-- public.guardians
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.guardians (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  first_name text NOT NULL,
  middle_name text NULL,
  last_name text NULL,
  phone text NULL,
  email text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL
);



CREATE INDEX IF NOT EXISTS guardians_name_idx
  ON public.guardians (org_id, first_name, last_name);

-- -----------------------------------------------------------------
-- public.client_profiles
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.client_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  first_name text NOT NULL,
  middle_name text NULL,
  last_name text NOT NULL,
  identity_number text NULL,
  phone text NULL,
  email text NULL,
  date_of_birth date NULL,
  default_notification_method text NOT NULL DEFAULT 'whatsapp',
  tags uuid[] NULL,
  onboarding_status text NOT NULL DEFAULT 'not_started',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  safety_note text NULL,
  metadata jsonb NULL,
  CONSTRAINT client_profiles_default_notification_method_check CHECK (default_notification_method IN ('whatsapp','email')),
  CONSTRAINT client_profiles_onboarding_status_check CHECK (onboarding_status IN ('not_started','pending_forms','approved'))
);



-- What whoever gives the lesson must know about the client: shown in the lesson window.
ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS safety_note text NULL;

CREATE INDEX IF NOT EXISTS client_profiles_name_idx ON public.client_profiles (org_id, first_name, last_name);

-- -----------------------------------------------------------------
-- public.client_settings_history (a client's dated settings)
-- -----------------------------------------------------------------
-- A setting of one client in force from an effective date, as "SettingsHistory" is for the
-- organisation. The key 'status' holds "active" or "inactive"; with no version the client is
-- active, and a temporary suspension is an "inactive" version followed by an "active" one
-- (api/_shared/client-status.js). The key 'price' holds {"amount": <agorot>} the customer's own
-- lesson price, or {"amount": null} for "no personal price from this date" (api/_shared/client-price.js; migrations/0010
-- replaced students.special_rate with it). "Active today" is the view client_status_today. The status is
-- written only by set_client_profile_status, which also updates the lessons in the same
-- transaction (migrations/0008 replaced client_profiles.is_active with this table).
CREATE TABLE IF NOT EXISTS public.client_settings_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NOT NULL REFERENCES public.client_profiles(id) ON DELETE CASCADE,
  setting_key text NOT NULL,
  effective_date date NOT NULL,
  settings_value jsonb NOT NULL,
  notes text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_settings_history_key_check CHECK (setting_key IN ('status', 'price')),
  CONSTRAINT client_settings_history_status_check CHECK (
    setting_key <> 'status' OR settings_value IN ('"active"'::jsonb, '"inactive"'::jsonb)
  ),
  CONSTRAINT client_settings_history_price_check CHECK (
    setting_key <> 'price'
    OR (
      jsonb_typeof(settings_value) = 'object'
      AND settings_value ? 'amount'
      AND (
        settings_value->'amount' = 'null'::jsonb
        OR (
          jsonb_typeof(settings_value->'amount') = 'number'
          AND (settings_value->>'amount')::numeric >= 0
          AND (settings_value->>'amount')::numeric = trunc((settings_value->>'amount')::numeric)
        )
      )
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS client_settings_history_version_uidx
  ON public.client_settings_history (org_id, client_profile_id, setting_key, effective_date);

DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS client_profiles_identity_number_unique_idx
    ON public.client_profiles (org_id, identity_number)
    WHERE identity_number IS NOT NULL AND identity_number <> '';
EXCEPTION
  WHEN others THEN NULL;
END $$;


DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS students_client_profile_id_uidx
    ON public.students (org_id, client_profile_id)
    WHERE client_profile_id IS NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS students_create_request_id_uidx
  ON public.students (org_id, create_request_id)
  WHERE create_request_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'students'
  ) AND EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'client_profiles'
  ) THEN
    ALTER TABLE public.students
      ADD CONSTRAINT students_client_profile_id_fkey
      FOREIGN KEY (client_profile_id)
      REFERENCES public.client_profiles(id);
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
  WHEN others THEN NULL;
END $$;


-- -----------------------------------------------------------------
-- public.client_guardians
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.client_guardians (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  relationship text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_guardians_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id),
  CONSTRAINT client_guardians_guardian_id_fkey FOREIGN KEY (guardian_id) REFERENCES public.guardians(id),
  CONSTRAINT client_guardians_relationship_check CHECK (relationship IN ('father','mother','self','caretaker','other'))
);


CREATE UNIQUE INDEX IF NOT EXISTS client_guardians_client_guardian_uidx
  ON public.client_guardians (org_id, client_profile_id, guardian_id);

CREATE INDEX IF NOT EXISTS client_guardians_client_profile_id_idx
  ON public.client_guardians (org_id, client_profile_id);

-- -----------------------------------------------------------------
-- public.Employees (complete table with payroll fields)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."Employees" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "user_id" uuid,
  "first_name" text NOT NULL,
  "middle_name" text,
  "last_name" text,
  "employee_id" text NOT NULL,
  "employee_type" text,
  "phone" text,
  "email" text,
  "start_date" date,
  "is_active" boolean DEFAULT true,
  "notes" text,
  "working_days" jsonb,
  "annual_leave_days" numeric, -- manual leave days per year; null = the organisation default (leave_entitlement_policy)
  "employment_scope" text,
  "instructor_types" uuid[],
  "metadata" jsonb,
  "end_date" date, -- the last day of work: a monthly salary is paid up to it
  "identity_number" text, -- apart from employee_id, the farm's own number of the employee
  CONSTRAINT "Employees_pkey" PRIMARY KEY ("id")
);


CREATE INDEX IF NOT EXISTS "Employees_name_idx" ON public."Employees" ("org_id", "first_name", "last_name");
CREATE INDEX IF NOT EXISTS "Employees_user_id_idx" ON public."Employees" ("org_id", "user_id");

-- An employee saved without a number gets the next free one of the org. Numbers of up to six digits count,
-- so an identity number used as a number does not push the next one. The lock keeps two employees who are
-- added at the same moment from getting the same number.
CREATE OR REPLACE FUNCTION public.assign_employee_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_number bigint;
BEGIN
  IF btrim(COALESCE(NEW.employee_id, '')) <> '' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('employee_number:' || NEW.org_id, 0));
  SELECT COALESCE(max(e.employee_id::bigint), 0) + 1 INTO v_number
  FROM public."Employees" AS e
  WHERE e.org_id = NEW.org_id AND e.id <> NEW.id AND e.employee_id ~ '^[0-9]{1,6}$';
  WHILE EXISTS (
    SELECT 1 FROM public."Employees" AS e WHERE e.org_id = NEW.org_id AND e.employee_id = v_number::text
  ) LOOP
    v_number := v_number + 1;
  END LOOP;
  NEW.employee_id := v_number::text;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS assign_employee_number_trg ON public."Employees";
CREATE TRIGGER assign_employee_number_trg
BEFORE INSERT OR UPDATE OF employee_id
ON public."Employees"
FOR EACH ROW
EXECUTE FUNCTION public.assign_employee_number();

-- -----------------------------------------------------------------
-- public.Services (service catalog)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."Services" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "name" text NOT NULL,
  "duration_minutes" bigint,
  "payment_model" text,
  "color" text,
  "is_active" boolean NOT NULL DEFAULT true,
  "metadata" jsonb,
  "required_forms" jsonb NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT "Services_pkey" PRIMARY KEY ("id"),
  CONSTRAINT Services_payment_model_check CHECK ("payment_model" IS NULL OR "payment_model" IN ('fixed_rate', 'per_student'))
);

-- -----------------------------------------------------------------
-- public.service_price_history (a service's price from an effective date)
-- -----------------------------------------------------------------
-- The price of a lesson is read as of the lesson's date: the customer's own price on that date
-- (client_settings_history, key 'price') when there is one, otherwise this one
-- (api/_shared/service-prices.js). Amounts are agorot. A service with no version has no price.
-- migrations/0010 replaced "Services".default_customer_charge_amount with this table.
CREATE TABLE IF NOT EXISTS public.service_price_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  service_id uuid NOT NULL REFERENCES public."Services"(id) ON DELETE CASCADE,
  effective_date date NOT NULL,
  amount integer NOT NULL,
  notes text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT service_price_history_amount_check CHECK (amount >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS service_price_history_version_uidx
  ON public.service_price_history (org_id, service_id, effective_date);

-- Migration: add required_forms config column to Services
ALTER TABLE public."Services"
  ADD COLUMN IF NOT EXISTS required_forms jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Migration: add report_form_id (per-service session-report template) to Services
-- (Session Reports Phase 2; see docs/plans/session-reports/session-reports.md)
-- NOTE: the foreign key to forms(id) is added later via ALTER TABLE, after the
-- forms table is defined (forms is created after Services in this file).
ALTER TABLE public."Services"
  ADD COLUMN IF NOT EXISTS report_form_id uuid NULL;

CREATE INDEX IF NOT EXISTS services_report_form_id_idx
  ON public."Services" (org_id, report_form_id) WHERE report_form_id IS NOT NULL;


-- -----------------------------------------------------------------
-- public.RateHistory (rate tracking per employee/service/date)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."RateHistory" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "rate" integer NOT NULL,
  "effective_date" date NOT NULL,
  "notes" text,
  "employee_id" uuid NOT NULL,
  "service_id" uuid,
  "metadata" jsonb,
  CONSTRAINT "RateHistory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RateHistory_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES public."Employees"("id"),
  CONSTRAINT "RateHistory_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES public."Services"("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RateHistory_employee_service_effective_date_key"
  ON public."RateHistory" ("org_id", "employee_id", "service_id", "effective_date");



CREATE TABLE IF NOT EXISTS public.employee_attendance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  employee_id uuid NOT NULL,
  attendance_date date NOT NULL,
  status text NOT NULL DEFAULT 'present',
  -- Work that is not a lesson: office hours, stable work, meetings. Lesson time is never stored
  -- here; it is read from the calendar when it is needed.
  other_minutes integer NOT NULL DEFAULT 0,
  notes text NULL,
  source_type text NOT NULL DEFAULT 'manual',
  version int NOT NULL DEFAULT 1,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT employee_attendance_records_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT employee_attendance_records_status_check CHECK (status IN ('present', 'partial', 'absent', 'remote')),
  CONSTRAINT employee_attendance_records_source_type_check CHECK (source_type IN ('manual', 'import'))
);

DROP INDEX IF EXISTS public.employee_attendance_records_employee_date_uidx;

CREATE UNIQUE INDEX IF NOT EXISTS employee_attendance_records_primary_date_uidx
  ON public.employee_attendance_records (org_id, employee_id, attendance_date);

CREATE INDEX IF NOT EXISTS employee_attendance_records_date_idx
  ON public.employee_attendance_records (org_id, attendance_date);

-- -----------------------------------------------------------------
-- public.employee_leave_entries
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.employee_leave_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  employee_id uuid NOT NULL,
  leave_type text NOT NULL,
  status text NOT NULL DEFAULT 'approved',
  duration_mode text NOT NULL DEFAULT 'full_day',
  half_day_part text NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  reason text NULL,
  notes text NULL,
  source_type text NOT NULL DEFAULT 'admin_manual',
  approved_by uuid NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT employee_leave_entries_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT employee_leave_entries_leave_type_check CHECK (leave_type IN ('employee_paid', 'system_paid', 'unpaid', 'half_day')),
  CONSTRAINT employee_leave_entries_status_check CHECK (status IN ('approved', 'cancelled')),
  CONSTRAINT employee_leave_entries_duration_mode_check CHECK (duration_mode IN ('full_day', 'half_day')),
  CONSTRAINT employee_leave_entries_half_day_part_check CHECK (half_day_part IS NULL OR half_day_part IN ('first_half', 'second_half'))
);


CREATE INDEX IF NOT EXISTS employee_leave_entries_employee_range_idx
  ON public.employee_leave_entries (org_id, employee_id, start_date, end_date);

-- -----------------------------------------------------------------
-- public.employee_leave_days
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.employee_leave_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  leave_entry_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  leave_date date NOT NULL,
  day_portion text NOT NULL DEFAULT 'full_day',
  leave_type text NOT NULL,
  balance_days_delta numeric NOT NULL DEFAULT 0,
  pay_fraction numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT employee_leave_days_leave_entry_id_fkey FOREIGN KEY (leave_entry_id) REFERENCES public.employee_leave_entries(id) ON DELETE CASCADE,
  CONSTRAINT employee_leave_days_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT employee_leave_days_day_portion_check CHECK (day_portion IN ('full_day', 'first_half', 'second_half')),
  CONSTRAINT employee_leave_days_leave_type_check CHECK (leave_type IN ('employee_paid', 'system_paid', 'unpaid', 'half_day'))
);


CREATE UNIQUE INDEX IF NOT EXISTS employee_leave_days_employee_date_uidx
  ON public.employee_leave_days (org_id, employee_id, leave_date);

CREATE INDEX IF NOT EXISTS employee_leave_days_entry_idx
  ON public.employee_leave_days (org_id, leave_entry_id);

-- -----------------------------------------------------------------
-- public.employee_leave_balance_events
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.employee_leave_balance_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  employee_id uuid NOT NULL,
  leave_entry_id uuid NULL,
  leave_day_id uuid NULL,
  event_type text NOT NULL,
  leave_type text NULL,
  quantity_days numeric NOT NULL,
  effective_date date NOT NULL,
  notes text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT employee_leave_balance_events_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT employee_leave_balance_events_leave_entry_id_fkey FOREIGN KEY (leave_entry_id) REFERENCES public.employee_leave_entries(id) ON DELETE SET NULL,
  CONSTRAINT employee_leave_balance_events_leave_day_id_fkey FOREIGN KEY (leave_day_id) REFERENCES public.employee_leave_days(id) ON DELETE SET NULL,
  CONSTRAINT employee_leave_balance_events_event_type_check CHECK (event_type IN ('allocation', 'carryover', 'adjustment', 'usage', 'reversal', 'correction'))
);


CREATE INDEX IF NOT EXISTS employee_leave_balance_events_employee_date_idx
  ON public.employee_leave_balance_events (org_id, employee_id, effective_date);
-- One balance change per key the form sends (api/_shared/insert-once.js).
CREATE UNIQUE INDEX IF NOT EXISTS employee_leave_balance_events_idempotency_uidx
  ON public.employee_leave_balance_events (org_id, (metadata->>'idempotency_key'))
  WHERE metadata->>'idempotency_key' IS NOT NULL;

-- -----------------------------------------------------------------
-- public.finance_corrections
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.finance_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  employee_id uuid NOT NULL,
  correction_type text NOT NULL,
  amount integer NOT NULL,
  effective_date date NOT NULL,
  notes text NULL,
  version int NOT NULL DEFAULT 1,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT finance_corrections_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT finance_corrections_correction_type_check CHECK (correction_type IN ('bonus', 'deduction', 'adjustment', 'correction'))
);


CREATE INDEX IF NOT EXISTS finance_corrections_employee_date_idx
  ON public.finance_corrections (org_id, employee_id, effective_date);
-- One pay correction per key the form sends (api/_shared/insert-once.js).
CREATE UNIQUE INDEX IF NOT EXISTS finance_corrections_idempotency_uidx
  ON public.finance_corrections (org_id, (metadata->>'idempotency_key'))
  WHERE metadata->>'idempotency_key' IS NOT NULL;

-- -----------------------------------------------------------------
-- public.instructor_profiles
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.instructor_profiles (
  employee_id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  break_time_minutes int NULL,
  metadata jsonb NULL,
  CONSTRAINT instructor_profiles_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id)
);



-- -----------------------------------------------------------------
-- public.instructor_service_capabilities
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.instructor_service_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  employee_id uuid NOT NULL,
  service_id uuid NOT NULL,
  max_students int NOT NULL DEFAULT 1,
  availability_windows jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata jsonb NULL,
  CONSTRAINT instructor_service_capabilities_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT instructor_service_capabilities_service_id_fkey FOREIGN KEY (service_id) REFERENCES public."Services"(id)
);


UPDATE public.instructor_service_capabilities
SET availability_windows = '[]'::jsonb
WHERE availability_windows IS NULL;


-- Only create the staging index if the named constraint does not already exist.
-- On first run: index is created here, then promoted to the constraint below (and renamed).
-- On re-run: the constraint (and its backing index under the constraint name) already exist,
-- so this block is skipped — preventing a redundant standalone unique index.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instructor_service_capabilities_org_employee_service_uniq'
      AND conrelid = 'public.instructor_service_capabilities'::regclass
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS instructor_service_capabilities_employee_service_uidx
      ON public.instructor_service_capabilities (org_id, employee_id, service_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS instructor_service_capabilities_employee_id_idx
  ON public.instructor_service_capabilities (org_id, employee_id);

-- Migration: promote unique index to a named constraint so ON CONFLICT upsert works
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instructor_service_capabilities_org_employee_service_uniq'
    AND conrelid = 'public.instructor_service_capabilities'::regclass
  ) THEN
    IF EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public'
      AND indexname = 'instructor_service_capabilities_employee_service_uidx'
    ) THEN
      ALTER TABLE public.instructor_service_capabilities
        ADD CONSTRAINT instructor_service_capabilities_org_employee_service_uniq
        UNIQUE USING INDEX instructor_service_capabilities_employee_service_uidx;
    ELSE
      ALTER TABLE public.instructor_service_capabilities
        ADD CONSTRAINT instructor_service_capabilities_org_employee_service_uniq
        UNIQUE (org_id, employee_id, service_id);
    END IF;
  END IF;
END $$;

-- -----------------------------------------------------------------
-- public.lesson_templates
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.lesson_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  student_id uuid NOT NULL,
  instructor_employee_id uuid NOT NULL,
  service_id uuid NOT NULL,
  day_of_week text NOT NULL,
  time_of_day time NOT NULL,
  duration_minutes int NOT NULL,
  valid_from date NOT NULL,
  valid_until date NULL,
  price_override integer NULL,
  notes_internal text NULL,
  flags jsonb NULL,
  is_active boolean NOT NULL DEFAULT true,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT lesson_templates_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT lesson_templates_instructor_employee_id_fkey FOREIGN KEY (instructor_employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT lesson_templates_service_id_fkey FOREIGN KEY (service_id) REFERENCES public."Services"(id),
  CONSTRAINT lesson_templates_day_of_week_check CHECK (day_of_week IN ('sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'))
);


CREATE INDEX IF NOT EXISTS lesson_templates_student_id_idx ON public.lesson_templates (org_id, student_id);
CREATE INDEX IF NOT EXISTS lesson_templates_instructor_day_time_idx ON public.lesson_templates (org_id, instructor_employee_id, day_of_week, time_of_day);

-- -----------------------------------------------------------------
-- public.lesson_template_participants
-- Tracks which students belong to a template (many-to-many).
-- lesson_templates.student_id is kept for backward compat but is
-- no longer the source of truth — use this table instead.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.lesson_template_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  template_id uuid NOT NULL REFERENCES public.lesson_templates(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES public.students(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The last day the student has this place; NULL while they keep it. Set when a client leaves the farm
  -- from a date (leave_client_from_date). A row whose day has passed is not a place any more.
  valid_until date NULL,
  CONSTRAINT lesson_template_participants_unique UNIQUE (template_id, student_id)
);

ALTER TABLE public.lesson_template_participants ADD COLUMN IF NOT EXISTS valid_until date NULL;

CREATE INDEX IF NOT EXISTS lesson_template_participants_template_idx ON public.lesson_template_participants (org_id, template_id);
CREATE INDEX IF NOT EXISTS lesson_template_participants_student_idx ON public.lesson_template_participants (org_id, student_id);

-- Migrate existing single-student templates into the participants table.
-- ON CONFLICT ensures this is safe to re-run.
INSERT INTO public.lesson_template_participants (org_id, template_id, student_id)
SELECT org_id, id AS template_id, student_id
FROM public.lesson_templates
WHERE student_id IS NOT NULL
ON CONFLICT (template_id, student_id) DO NOTHING;

-- Make student_id nullable now that lesson_template_participants is the SSOT.
-- Existing rows retain their value; new templates set it to NULL.
ALTER TABLE public.lesson_templates ALTER COLUMN student_id DROP NOT NULL;

-- One instructor has no two active templates at the same time. The API answers this with a list of the
-- templates; the trigger holds it when two requests arrive together. It checks a new template and a
-- change of the place or the dates of one. A restore writes the saved rows as they are.
CREATE OR REPLACE FUNCTION public.validate_lesson_template_no_active_overlap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF COALESCE(NEW.is_active, true) = false THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_active
    AND (NEW.instructor_employee_id, NEW.day_of_week, NEW.time_of_day, NEW.duration_minutes, NEW.valid_from, NEW.valid_until)
      IS NOT DISTINCT FROM
      (OLD.instructor_employee_id, OLD.day_of_week, OLD.time_of_day, OLD.duration_minutes, OLD.valid_from, OLD.valid_until) THEN
    RETURN NEW;
  END IF;
  IF auth.role() = 'service_role'
    AND NULLIF(current_setting('request.headers', true), '')::json ->> 'x-reinex-log-delete' = 'restore' THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('lesson_template_slot:' || NEW.org_id || NEW.instructor_employee_id, 0));

  IF NEW.valid_until IS NOT NULL AND NEW.valid_until < NEW.valid_from THEN
    RAISE EXCEPTION 'invalid_valid_until' USING ERRCODE = '22007';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.lesson_templates existing
    WHERE existing.id IS DISTINCT FROM NEW.id
      AND existing.org_id = NEW.org_id
      AND existing.instructor_employee_id = NEW.instructor_employee_id
      AND existing.day_of_week = NEW.day_of_week
      AND existing.is_active = true
      AND NEW.valid_from <= COALESCE(existing.valid_until, DATE '9999-12-31')
      AND existing.valid_from <= COALESCE(NEW.valid_until, DATE '9999-12-31')
      AND (
        ((EXTRACT(HOUR FROM existing.time_of_day)::int * 60) + EXTRACT(MINUTE FROM existing.time_of_day)::int)
          < ((EXTRACT(HOUR FROM NEW.time_of_day)::int * 60) + EXTRACT(MINUTE FROM NEW.time_of_day)::int + NEW.duration_minutes)
      )
      AND (
        ((EXTRACT(HOUR FROM NEW.time_of_day)::int * 60) + EXTRACT(MINUTE FROM NEW.time_of_day)::int)
          < ((EXTRACT(HOUR FROM existing.time_of_day)::int * 60) + EXTRACT(MINUTE FROM existing.time_of_day)::int + existing.duration_minutes)
      )
  ) THEN
    RAISE EXCEPTION 'instructor_template_time_conflict'
      USING ERRCODE = '23P01',
            DETAIL = 'lesson_templates_active_overlap';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_lesson_templates_no_active_overlap
  BEFORE INSERT OR UPDATE ON public.lesson_templates
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_lesson_template_no_active_overlap();


CREATE TABLE IF NOT EXISTS public.lesson_template_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  template_id uuid NOT NULL,
  target_date date NOT NULL,
  override_type text NOT NULL,
  new_instructor_employee_id uuid NULL,
  new_service_id uuid NULL,
  new_time_of_day time NULL,
  new_duration_minutes int NULL,
  note text NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lesson_template_overrides_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.lesson_templates(id),
  CONSTRAINT lesson_template_overrides_new_instructor_employee_id_fkey FOREIGN KEY (new_instructor_employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT lesson_template_overrides_new_service_id_fkey FOREIGN KEY (new_service_id) REFERENCES public."Services"(id),
  CONSTRAINT lesson_template_overrides_override_type_check CHECK (override_type IN ('cancel','modify'))
);

CREATE UNIQUE INDEX IF NOT EXISTS lesson_template_overrides_template_date_uidx
  ON public.lesson_template_overrides (org_id, template_id, target_date);

CREATE INDEX IF NOT EXISTS lesson_template_overrides_target_date_idx
  ON public.lesson_template_overrides (org_id, target_date);

-- -----------------------------------------------------------------
-- public.lesson_instances
-- -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lesson_instances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  template_id uuid NULL,
  -- The date the template put this lesson on. It never changes, also when the lesson moves, so a
  -- generation knows that the template's lesson of that week exists.
  template_occurrence_date date NULL,
  applied_override_id uuid NULL,
  datetime_start timestamptz NOT NULL,
  duration_minutes int NOT NULL,
  instructor_employee_id uuid NOT NULL,
  service_id uuid NOT NULL,
  status text NOT NULL,
  documentation_status text NOT NULL DEFAULT 'undocumented',
  created_source text NOT NULL,
  version int NOT NULL DEFAULT 1,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  -- The key of the request that created the lesson: a repeated request gets the same lesson
  -- (create_lesson_with_participants).
  idempotency_key text NULL,
  CONSTRAINT lesson_instances_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.lesson_templates(id),
  CONSTRAINT lesson_instances_instructor_employee_id_fkey FOREIGN KEY (instructor_employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT lesson_instances_service_id_fkey FOREIGN KEY (service_id) REFERENCES public."Services"(id),
  CONSTRAINT lesson_instances_applied_override_id_fkey FOREIGN KEY (applied_override_id) REFERENCES public.lesson_template_overrides(id),
  CONSTRAINT lesson_instances_documentation_status_check CHECK (documentation_status IN ('undocumented','documented')),
  CONSTRAINT lesson_instances_created_source_check CHECK (created_source IN ('weekly_generation','one_time','manual_reschedule','migration'))
);


DO $$
BEGIN
  UPDATE public.lesson_instances
  SET status = CASE
    WHEN regexp_replace(lower(coalesce(status, '')), '[[:space:]]+', '', 'g') IN ('cancelled_student', 'cancelled_clinic', 'no_show', 'cancelled') THEN 'cancelled'
    WHEN regexp_replace(lower(coalesce(status, '')), '[[:space:]]+', '', 'g') = 'completed' THEN 'completed'
    WHEN regexp_replace(lower(coalesce(status, '')), '[[:space:]]+', '', 'g') = 'scheduled' THEN 'scheduled'
    ELSE status
  END
  WHERE status IS NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  UPDATE public.lesson_instances
  SET documentation_status = regexp_replace(lower(coalesce(documentation_status, '')), '[[:space:]]+', '', 'g')
  WHERE documentation_status IS NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

ALTER TABLE public.lesson_instances
  DROP CONSTRAINT IF EXISTS lesson_instances_status_check;

ALTER TABLE public.lesson_instances
  ADD CONSTRAINT lesson_instances_status_check
  CHECK (status IN ('scheduled', 'completed', 'cancelled'));

DO $$
BEGIN
  UPDATE public.lesson_instances
  SET created_source = CASE
    WHEN regexp_replace(lower(coalesce(created_source, '')), '[[:space:]]+', '', 'g') IN ('weekly_generation', 'one_time', 'manual_reschedule', 'migration')
      THEN regexp_replace(lower(coalesce(created_source, '')), '[[:space:]]+', '', 'g')
    WHEN regexp_replace(lower(coalesce(created_source, '')), '[[:space:]]+', '', 'g') IN ('manual', 'manual_create', 'one-off', 'one_off')
      THEN 'one_time'
    WHEN regexp_replace(lower(coalesce(created_source, '')), '[[:space:]]+', '', 'g') IN ('reschedule', 'manual-reschedule', 'manualreschedule')
      THEN 'manual_reschedule'
    ELSE created_source
  END
  WHERE created_source IS NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

ALTER TABLE public.lesson_instances
  ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS lesson_instances_idempotency_uidx
  ON public.lesson_instances (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS lesson_instances_datetime_start_idx ON public.lesson_instances (org_id, datetime_start);
CREATE INDEX IF NOT EXISTS lesson_instances_instructor_datetime_idx ON public.lesson_instances (org_id, instructor_employee_id, datetime_start);
CREATE UNIQUE INDEX IF NOT EXISTS lesson_instances_template_occurrence_uidx
  ON public.lesson_instances (org_id, template_id, template_occurrence_date)
  WHERE template_occurrence_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS lesson_instances_applied_override_id_idx ON public.lesson_instances (org_id, applied_override_id) WHERE applied_override_id IS NOT NULL;

-- -----------------------------------------------------------------
-- public.lesson_participants
-- -----------------------------------------------------------------
-- metadata.workflow may hold participant-level workflow decisions used by the
-- calendar closeout flow, such as student billing, instructor compensation, and
-- HMO claim decisions. These values are source-side workflow inputs only; they
-- do not replace dedicated financial or task artifact tables.

CREATE TABLE IF NOT EXISTS public.lesson_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  lesson_instance_id uuid NOT NULL,
  client_profile_id uuid NOT NULL,
  student_id uuid NULL,
  participant_status text NOT NULL,
  documentation_ref jsonb NULL,
  reminder_sent boolean NOT NULL DEFAULT false,
  reminder_seen boolean NOT NULL DEFAULT false,
  attendance_confirmed_at timestamptz NULL,
  attendance_confirmed_by uuid NULL,
  documented_at timestamptz NULL,
  documented_by uuid NULL,
  locked_at timestamptz NULL,
  version int NOT NULL DEFAULT 1,
  updated_by uuid NULL,
  metadata jsonb NULL,
  -- The waiver ("ביטול גבייה", stage 7): the one fact that frees the student from this lesson's
  -- charge. The instructor's pay for a waived absence is the answer stored next to it in
  -- metadata.workflow.instructor_compensation.decision (PD20). It does not change the fund side.
  charge_waived_at timestamptz NULL,
  charge_waiver_reason text NULL,
  charge_waived_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  -- The price typed for this participant's lesson (a one-time customer), in agorot. It stays with the
  -- lesson when it moves or changes service, and comes before the personal and the service price.
  agreed_price_agorot integer NULL,
  CONSTRAINT lesson_participants_agreed_price_check CHECK (agreed_price_agorot >= 0),
  CONSTRAINT lesson_participants_lesson_instance_id_fkey FOREIGN KEY (lesson_instance_id) REFERENCES public.lesson_instances(id),
  CONSTRAINT lesson_participants_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id),
  CONSTRAINT lesson_participants_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT lesson_participants_participant_status_check CHECK (participant_status IN ('scheduled','attended','cancelled_student','cancelled_clinic','no_show'))
);


DO $$
BEGIN
  UPDATE public.lesson_participants
  SET participant_status = regexp_replace(lower(coalesce(participant_status, '')), '[[:space:]]+', '', 'g')
  WHERE participant_status IS NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

ALTER TABLE public.lesson_participants
  ADD COLUMN IF NOT EXISTS charge_waived_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS charge_waiver_reason text NULL,
  ADD COLUMN IF NOT EXISTS charge_waived_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS lesson_participants_instance_client_profile_uidx
  ON public.lesson_participants (org_id, lesson_instance_id, client_profile_id);

CREATE INDEX IF NOT EXISTS lesson_participants_client_profile_id_idx
  ON public.lesson_participants (org_id, client_profile_id);

-- Reading lessons with their participants, and deleting a lesson, look participants up by lesson only.
CREATE INDEX IF NOT EXISTS lesson_participants_lesson_instance_id_idx
  ON public.lesson_participants (lesson_instance_id);
CREATE INDEX IF NOT EXISTS lesson_participants_student_id_idx
  ON public.lesson_participants (org_id, student_id);

DO $$
BEGIN
  UPDATE public.lesson_participants lp
  SET client_profile_id = s.client_profile_id
  FROM public.students s
  WHERE lp.student_id = s.id
    AND lp.client_profile_id IS NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;


DO $$
BEGIN
  ALTER TABLE public.lesson_participants ALTER COLUMN student_id DROP NOT NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS lesson_participants_locked_at_idx
  ON public.lesson_participants (org_id, locked_at) WHERE locked_at IS NOT NULL;

-- -----------------------------------------------------------------
-- public.instructor_breaks
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.instructor_breaks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  instructor_employee_id uuid NOT NULL,
  datetime_start timestamptz NOT NULL,
  duration_minutes int NOT NULL,
  break_type text NOT NULL DEFAULT 'break',
  note text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  break_template_id uuid NULL,
  -- The date the break template put this break on; it never changes, also when the break moves.
  template_occurrence_date date NULL,
  metadata jsonb NULL,
  CONSTRAINT instructor_breaks_instructor_employee_id_fkey FOREIGN KEY (instructor_employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT instructor_breaks_break_type_check CHECK (break_type IN ('break', 'meeting', 'unavailable', 'personal'))
);

CREATE INDEX IF NOT EXISTS instructor_breaks_datetime_start_idx
  ON public.instructor_breaks (org_id, datetime_start);
CREATE INDEX IF NOT EXISTS instructor_breaks_instructor_datetime_idx
  ON public.instructor_breaks (org_id, instructor_employee_id, datetime_start);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'instructor_breaks_created_by_fkey'
  ) THEN
    ALTER TABLE public.instructor_breaks
      ADD CONSTRAINT instructor_breaks_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.instructor_breaks
    ADD COLUMN IF NOT EXISTS break_template_id uuid NULL;
EXCEPTION
  WHEN undefined_table THEN NULL;
END $$;

-- Breaks that did not come from a template have NULL here, and NULLs never collide.
CREATE UNIQUE INDEX IF NOT EXISTS instructor_breaks_template_occurrence_uidx
  ON public.instructor_breaks (org_id, break_template_id, template_occurrence_date);
CREATE INDEX IF NOT EXISTS instructor_breaks_template_idx
  ON public.instructor_breaks (org_id, break_template_id) WHERE break_template_id IS NOT NULL;

-- -----------------------------------------------------------------
-- public.instructor_break_templates
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.instructor_break_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  instructor_employee_id uuid NOT NULL,
  day_of_week text NOT NULL,
  time_of_day time NOT NULL,
  duration_minutes int NOT NULL,
  break_type text NOT NULL DEFAULT 'break',
  note text NULL,
  valid_from date NULL,
  valid_until date NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT instructor_break_templates_instructor_fkey FOREIGN KEY (instructor_employee_id) REFERENCES public."Employees"(id),
  CONSTRAINT instructor_break_templates_break_type_check CHECK (break_type IN ('break', 'meeting', 'unavailable', 'personal')),
  CONSTRAINT instructor_break_templates_day_of_week_check CHECK (day_of_week IN ('sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'))
);

CREATE INDEX IF NOT EXISTS instructor_break_templates_instructor_idx
  ON public.instructor_break_templates (org_id, instructor_employee_id);
CREATE INDEX IF NOT EXISTS instructor_break_templates_active_idx
  ON public.instructor_break_templates (org_id, is_active);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'instructor_break_templates_created_by_fkey') THEN
    ALTER TABLE public.instructor_break_templates
      ADD CONSTRAINT instructor_break_templates_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'instructor_breaks_break_template_id_fkey') THEN
    ALTER TABLE public.instructor_breaks
      ADD CONSTRAINT instructor_breaks_break_template_id_fkey
      FOREIGN KEY (break_template_id) REFERENCES public.instructor_break_templates(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

-- (tenant_audit_log removed — replaced by unified public.audit_log in Control Tables section above)

-- -----------------------------------------------------------------
-- public.hmo_providers
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.hmo_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  claim_submission_mode text NOT NULL DEFAULT 'amount',
  claim_payment_timing text NOT NULL DEFAULT 'after_submission',
  claim_reference_required boolean NOT NULL DEFAULT false,
  claim_period_granularity text NOT NULL DEFAULT 'monthly',
  claim_payment_matching_mode text NOT NULL DEFAULT 'batch_amount',
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hmo_providers_claim_submission_mode_check CHECK (claim_submission_mode IN ('amount', 'unit_count', 'hybrid')),
  CONSTRAINT hmo_providers_claim_payment_timing_check CHECK (claim_payment_timing IN ('after_submission', 'monthly', 'quarterly', 'custom')),
  CONSTRAINT hmo_providers_claim_period_granularity_check CHECK (claim_period_granularity IN ('monthly', 'quarterly', 'custom')),
  CONSTRAINT hmo_providers_claim_payment_matching_mode_check CHECK (claim_payment_matching_mode IN ('batch_amount', 'line_amount', 'unit_count', 'manual_reconciliation'))
);

-- A fund that needs the authorization number on every submitted line (Meuhedet): a covered line
-- without one is an exception in the HMO pipeline (stage 7 S7).
ALTER TABLE public.hmo_providers
  ADD COLUMN IF NOT EXISTS requires_authorization_reference boolean NOT NULL DEFAULT false;

ALTER TABLE public.hmo_providers
  ADD COLUMN IF NOT EXISTS claim_submission_mode text NOT NULL DEFAULT 'amount',
  ADD COLUMN IF NOT EXISTS claim_payment_timing text NOT NULL DEFAULT 'after_submission',
  ADD COLUMN IF NOT EXISTS claim_reference_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS claim_period_granularity text NOT NULL DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS claim_payment_matching_mode text NOT NULL DEFAULT 'batch_amount';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hmo_providers_claim_submission_mode_check') THEN
    ALTER TABLE public.hmo_providers
      ADD CONSTRAINT hmo_providers_claim_submission_mode_check
      CHECK (claim_submission_mode IN ('amount', 'unit_count', 'hybrid'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hmo_providers_claim_payment_timing_check') THEN
    ALTER TABLE public.hmo_providers
      ADD CONSTRAINT hmo_providers_claim_payment_timing_check
      CHECK (claim_payment_timing IN ('after_submission', 'monthly', 'quarterly', 'custom'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hmo_providers_claim_period_granularity_check') THEN
    ALTER TABLE public.hmo_providers
      ADD CONSTRAINT hmo_providers_claim_period_granularity_check
      CHECK (claim_period_granularity IN ('monthly', 'quarterly', 'custom'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hmo_providers_claim_payment_matching_mode_check') THEN
    ALTER TABLE public.hmo_providers
      ADD CONSTRAINT hmo_providers_claim_payment_matching_mode_check
      CHECK (claim_payment_matching_mode IN ('batch_amount', 'line_amount', 'unit_count', 'manual_reconciliation'));
  END IF;
END $$;


CREATE UNIQUE INDEX IF NOT EXISTS hmo_providers_name_uidx
  ON public.hmo_providers (org_id, lower(name));

-- -----------------------------------------------------------------
-- public.hmo_provider_tracks
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.hmo_provider_tracks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  provider_id uuid NOT NULL,
  service_id uuid NULL,
  name text NOT NULL,
  payment_mode text NOT NULL DEFAULT 'partially_paid_by_hmo',
  -- The amounts are dated: hmo_track_price_history (migrations/0013 moved them there).
  default_post_coverage_policy text NOT NULL DEFAULT 'service_default',
  default_workflow_notes text NULL,
  is_active boolean NOT NULL DEFAULT true,
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hmo_provider_tracks_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.hmo_providers(id) ON DELETE RESTRICT,
  CONSTRAINT hmo_provider_tracks_service_id_fkey FOREIGN KEY (service_id) REFERENCES public."Services"(id),
  CONSTRAINT hmo_provider_tracks_payment_mode_check CHECK (payment_mode IN ('fully_paid_by_hmo', 'partially_paid_by_hmo', 'fully_paid_by_customer')),
  CONSTRAINT hmo_provider_tracks_post_coverage_policy_check CHECK (default_post_coverage_policy IN ('service_default', 'explicit_customer_charge', 'manual_block'))
);

ALTER TABLE public.hmo_provider_tracks
  ADD COLUMN IF NOT EXISTS default_post_coverage_policy text NOT NULL DEFAULT 'service_default';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hmo_provider_tracks_post_coverage_policy_check'
  ) THEN
    ALTER TABLE public.hmo_provider_tracks
      ADD CONSTRAINT hmo_provider_tracks_post_coverage_policy_check
      CHECK (default_post_coverage_policy IN ('service_default', 'explicit_customer_charge', 'manual_block'));
  END IF;
END $$;



DROP INDEX IF EXISTS hmo_provider_tracks_provider_name_uidx;

CREATE UNIQUE INDEX IF NOT EXISTS hmo_provider_tracks_provider_service_name_uidx
  ON public.hmo_provider_tracks (org_id, provider_id, service_id, lower(name));

CREATE INDEX IF NOT EXISTS hmo_provider_tracks_provider_id_idx
  ON public.hmo_provider_tracks (org_id, provider_id);

CREATE INDEX IF NOT EXISTS hmo_provider_tracks_service_id_idx
  ON public.hmo_provider_tracks (org_id, service_id);

-- -----------------------------------------------------------------
-- public.hmo_track_price_history (a track's amounts from an effective date)
-- -----------------------------------------------------------------
-- The copay, the claim from the fund and the student's amount after the quota, in agorot, each
-- version in force from its date until the next (api/_shared/hmo-track-prices.js). An authorization
-- amount left empty is its track's amount on the lesson date. migrations/0013 replaced the track's
-- default_customer_charge_amount, default_insurer_claim_amount and
-- default_post_coverage_customer_charge_amount with this table.
CREATE TABLE IF NOT EXISTS public.hmo_track_price_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  track_id uuid NOT NULL REFERENCES public.hmo_provider_tracks(id) ON DELETE CASCADE,
  effective_date date NOT NULL,
  customer_charge_amount integer NOT NULL,
  insurer_claim_amount integer NOT NULL,
  post_coverage_customer_charge_amount integer NULL,
  notes text NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hmo_track_price_history_amounts_check CHECK (
    customer_charge_amount >= 0
    AND insurer_claim_amount >= 0
    AND (post_coverage_customer_charge_amount IS NULL OR post_coverage_customer_charge_amount >= 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS hmo_track_price_history_version_uidx
  ON public.hmo_track_price_history (org_id, track_id, effective_date);

-- -----------------------------------------------------------------
-- public.hmo_authorizations
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.hmo_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  student_id uuid NOT NULL,
  service_id uuid NOT NULL,
  provider_id uuid NOT NULL,
  provider_track_id uuid NOT NULL,
  authorization_reference text NULL,
  authorized_lessons int NOT NULL DEFAULT 0,
  -- Required (migrations/0019): without a start date every earlier lesson of the student in the
  -- service would take the authorization's slots.
  valid_from date NOT NULL,
  expires_at date NULL,
  reminder_date date NULL,
  -- An empty amount follows the track's amount on the lesson date (hmo_track_price_history); a set
  -- amount is the authorization's own (migrations/0013).
  covered_customer_charge_amount integer NULL,
  covered_insurer_claim_amount integer NULL,
  post_coverage_policy text NOT NULL DEFAULT 'manual_block',
  post_coverage_customer_charge_amount integer NULL,
  customer_charge_amount_override integer NULL,
  insurer_claim_amount_override integer NULL,
  contracted_rate_amount integer NOT NULL DEFAULT 0,
  workflow_notes_override text NULL,
  status text NOT NULL DEFAULT 'active',
  notes text NULL,
  metadata jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hmo_authorizations_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT hmo_authorizations_service_id_fkey FOREIGN KEY (service_id) REFERENCES public."Services"(id),
  CONSTRAINT hmo_authorizations_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.hmo_providers(id) ON DELETE RESTRICT,
  CONSTRAINT hmo_authorizations_provider_track_id_fkey FOREIGN KEY (provider_track_id) REFERENCES public.hmo_provider_tracks(id) ON DELETE RESTRICT,
  CONSTRAINT hmo_authorizations_status_check CHECK (status IN ('active', 'cancelled', 'completed', 'expired')),
  CONSTRAINT hmo_authorizations_authorized_lessons_non_negative_check CHECK (authorized_lessons >= 0),
  CONSTRAINT hmo_authorizations_covered_customer_charge_non_negative_check CHECK (covered_customer_charge_amount >= 0),
  CONSTRAINT hmo_authorizations_covered_insurer_claim_non_negative_check CHECK (covered_insurer_claim_amount >= 0),
  CONSTRAINT hmo_authorizations_post_coverage_policy_check CHECK (post_coverage_policy IN ('service_default', 'explicit_customer_charge', 'manual_block')),
  CONSTRAINT hmo_authorizations_post_coverage_customer_charge_non_negative_check CHECK (post_coverage_customer_charge_amount IS NULL OR post_coverage_customer_charge_amount >= 0),
  CONSTRAINT hmo_authorizations_customer_override_non_negative_check CHECK (customer_charge_amount_override IS NULL OR customer_charge_amount_override >= 0),
  CONSTRAINT hmo_authorizations_insurer_override_non_negative_check CHECK (insurer_claim_amount_override IS NULL OR insurer_claim_amount_override >= 0)
);

ALTER TABLE public.hmo_authorizations
  ADD COLUMN IF NOT EXISTS covered_customer_charge_amount integer NULL,
  ADD COLUMN IF NOT EXISTS covered_insurer_claim_amount integer NULL,
  ADD COLUMN IF NOT EXISTS post_coverage_policy text NOT NULL DEFAULT 'manual_block',
  ADD COLUMN IF NOT EXISTS post_coverage_customer_charge_amount integer NULL;
ALTER TABLE public.hmo_authorizations
  ALTER COLUMN covered_customer_charge_amount DROP NOT NULL,
  ALTER COLUMN covered_customer_charge_amount DROP DEFAULT,
  ALTER COLUMN covered_insurer_claim_amount DROP NOT NULL,
  ALTER COLUMN covered_insurer_claim_amount DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hmo_authorizations_covered_customer_charge_non_negative_check'
  ) THEN
    ALTER TABLE public.hmo_authorizations
      ADD CONSTRAINT hmo_authorizations_covered_customer_charge_non_negative_check
      CHECK (covered_customer_charge_amount >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hmo_authorizations_covered_insurer_claim_non_negative_check'
  ) THEN
    ALTER TABLE public.hmo_authorizations
      ADD CONSTRAINT hmo_authorizations_covered_insurer_claim_non_negative_check
      CHECK (covered_insurer_claim_amount >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hmo_authorizations_post_coverage_policy_check'
  ) THEN
    ALTER TABLE public.hmo_authorizations
      ADD CONSTRAINT hmo_authorizations_post_coverage_policy_check
      CHECK (post_coverage_policy IN ('service_default', 'explicit_customer_charge', 'manual_block'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hmo_authorizations_post_coverage_customer_charge_non_negative_check'
  ) THEN
    ALTER TABLE public.hmo_authorizations
      ADD CONSTRAINT hmo_authorizations_post_coverage_customer_charge_non_negative_check
      CHECK (post_coverage_customer_charge_amount IS NULL OR post_coverage_customer_charge_amount >= 0);
  END IF;
END $$;



CREATE INDEX IF NOT EXISTS hmo_authorizations_student_id_idx
  ON public.hmo_authorizations (org_id, student_id);

CREATE INDEX IF NOT EXISTS hmo_authorizations_service_id_idx
  ON public.hmo_authorizations (org_id, service_id);

CREATE INDEX IF NOT EXISTS hmo_authorizations_provider_id_idx
  ON public.hmo_authorizations (org_id, provider_id);

CREATE INDEX IF NOT EXISTS hmo_authorizations_provider_track_id_idx
  ON public.hmo_authorizations (org_id, provider_track_id);

DROP INDEX IF EXISTS hmo_authorizations_active_student_service_uidx;

-- A student has one active authorization per service on every date: two would both claim the lesson.
-- Both end dates are inside the range, and no end date means open. The API turns the refusal into
-- authorization_overlap_conflict.
DO $$
BEGIN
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

CREATE INDEX IF NOT EXISTS hmo_authorizations_student_service_status_idx
  ON public.hmo_authorizations (org_id, student_id, service_id, status);

-- -----------------------------------------------------------------
-- public.insurance_submissions (a line submitted to an HMO; stage 7 S7)
-- -----------------------------------------------------------------
-- The fact that a lesson participant was submitted to the fund: against which authorization, when
-- and by whom. Everything else (amount, instructor, stage) is read live from the lesson
-- (api/_shared/hmo-pipeline.js). A mark made by mistake is voided (voided_at), never deleted. A line
-- the fund rejected keeps its row with rejected_at (migrations/0016): it is no longer active, leaves
-- the expected amount and frees its slot; client_charge is what the client pays for it ('copay' by
-- default, or 'full'); resolution is 'resubmitted' (a new active row is the new submission) or
-- 'closed'. One participant has at most one active row (not voided, not rejected). migrations/0014
-- copied the submitted claim batch items here.
CREATE TABLE IF NOT EXISTS public.insurance_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  lesson_participant_id uuid NOT NULL REFERENCES public.lesson_participants(id) ON DELETE RESTRICT,
  hmo_authorization_id uuid NOT NULL REFERENCES public.hmo_authorizations(id) ON DELETE RESTRICT,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  voided_at timestamptz NULL,
  voided_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  rejected_at timestamptz NULL,
  rejected_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  rejection_reason text NULL,
  client_charge text NOT NULL DEFAULT 'copay',
  resolution text NULL,
  resolved_at timestamptz NULL,
  resolved_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  resolution_note text NULL,
  CONSTRAINT insurance_submissions_client_charge_check CHECK (client_charge IN ('copay', 'full')),
  CONSTRAINT insurance_submissions_resolution_check CHECK (
    resolution IS NULL OR (resolution IN ('resubmitted', 'closed') AND rejected_at IS NOT NULL)
  )
);

-- Deleting a participant checks here that no line sent to a fund points at it.
CREATE INDEX IF NOT EXISTS insurance_submissions_lesson_participant_id_idx
  ON public.insurance_submissions (lesson_participant_id);
CREATE UNIQUE INDEX IF NOT EXISTS insurance_submissions_active_uidx
  ON public.insurance_submissions (org_id, lesson_participant_id)
  WHERE voided_at IS NULL AND rejected_at IS NULL;
CREATE INDEX IF NOT EXISTS insurance_submissions_authorization_idx
  ON public.insurance_submissions (org_id, hmo_authorization_id);

-- -----------------------------------------------------------------
-- public.hmo_month_closures (a fund's month closed with a gap; stage 7 S7)
-- -----------------------------------------------------------------
-- The office closes a fund's service month that was paid less than submitted: the gap and the
-- reason. Allowed only when no rejected line of the month is open (api/_shared/hmo-pipeline.js). A
-- closure is reopened by voiding it; one active closure per fund and month.
CREATE TABLE IF NOT EXISTS public.hmo_month_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  hmo_provider_id uuid NOT NULL REFERENCES public.hmo_providers(id) ON DELETE RESTRICT,
  service_month date NOT NULL,
  gap_amount integer NOT NULL CHECK (gap_amount >= 0),
  reason text NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  voided_at timestamptz NULL,
  voided_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  CONSTRAINT hmo_month_closures_month_check CHECK (extract(day FROM service_month) = 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS hmo_month_closures_active_uidx
  ON public.hmo_month_closures (org_id, hmo_provider_id, service_month)
  WHERE voided_at IS NULL;

-- -----------------------------------------------------------------
-- public.ledger_transactions (replaces consumption_entries)
-- Double-entry-like ledger: balance = SUM(CREDIT) - SUM(DEBIT)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.ledger_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NULL,
  student_id uuid NULL,
  amount integer NOT NULL,
  invoice_id text NULL,
  invoice_link text NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ledger_account_id uuid NULL,
  direction text NOT NULL,
  effective_at timestamptz NOT NULL,
  source_type text NULL,
  source_id uuid NULL,
  lesson_instance_id uuid NULL,
  lesson_participant_id uuid NULL,
  hmo_provider_id uuid NULL,
  hmo_authorization_id uuid NULL,
  service_id uuid NULL,
  rate_source text NULL,
  reverses_transaction_id uuid NULL,
  external_reference text NULL,
  metadata jsonb NULL,
  CONSTRAINT ledger_transactions_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id) ON DELETE CASCADE,
  CONSTRAINT ledger_transactions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE,
  CONSTRAINT ledger_transactions_direction_check CHECK (direction IN ('CREDIT', 'DEBIT')),
  CONSTRAINT ledger_transactions_amount_non_negative_check CHECK (amount >= 0)
);

ALTER TABLE public.ledger_transactions
  ALTER COLUMN client_profile_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS ledger_transactions_client_profile_id_idx
  ON public.ledger_transactions (org_id, client_profile_id);
CREATE INDEX IF NOT EXISTS ledger_transactions_student_id_idx
  ON public.ledger_transactions (org_id, student_id);
CREATE INDEX IF NOT EXISTS ledger_transactions_created_at_idx
  ON public.ledger_transactions (org_id, created_at);
-- A payment, refund or manual adjustment is saved once per idempotency key the form sends
-- (BillingLedgerService appendManualTransactionOnce): a second request with the same key is refused
-- here and the API returns the row already saved. Rows without a key are not in the index.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_transactions_idempotency_uidx
  ON public.ledger_transactions (org_id, (metadata->>'idempotency_key'))
  WHERE metadata->>'idempotency_key' IS NOT NULL;
-- A row is reversed once: two reversals that arrive together leave one row.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_transactions_reversal_uidx
  ON public.ledger_transactions (org_id, reverses_transaction_id)
  WHERE reverses_transaction_id IS NOT NULL;
-- The month of lessons an HMO payment pays for (stage 7 S7), as the first day of that month; the user
-- picks a month and a year. Required by the API for a payment from a fund, empty on every other row.
-- effective_at keeps the date the money arrived.
ALTER TABLE public.ledger_transactions
  ADD COLUMN IF NOT EXISTS service_month date NULL;
ALTER TABLE public.ledger_transactions
  DROP CONSTRAINT IF EXISTS ledger_transactions_service_month_first_day_check;
ALTER TABLE public.ledger_transactions
  ADD CONSTRAINT ledger_transactions_service_month_first_day_check
  CHECK (service_month IS NULL OR service_month = date_trunc('month', service_month)::date);

-- Every ledger row belongs to a client or to a fund.
CREATE OR REPLACE FUNCTION public.ledger_transactions_require_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.client_profile_id IS NULL AND NEW.hmo_provider_id IS NULL THEN
    RAISE EXCEPTION 'ledger_transactions requires client_profile_id or hmo_provider_id';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ledger_transactions_require_owner_trg ON public.ledger_transactions;
CREATE TRIGGER ledger_transactions_require_owner_trg
BEFORE INSERT OR UPDATE OF client_profile_id, hmo_provider_id
ON public.ledger_transactions
FOR EACH ROW
EXECUTE FUNCTION public.ledger_transactions_require_owner();

-- -----------------------------------------------------------------
-- public.forms
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  name text NOT NULL,
  description text NULL,
  form_usage text NOT NULL DEFAULT 'general',
  form_schema jsonb NOT NULL,
  alert_rules jsonb NULL,
  visibility_rules jsonb NULL,
  version int NOT NULL DEFAULT 1,
  published_at timestamptz NULL,
  archived_at timestamptz NULL,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT true,
  metadata jsonb NULL,
  CONSTRAINT forms_form_usage_check CHECK (form_usage IN ('general','waiting_list_intake','required_form','session_report'))
);



UPDATE public.forms
SET form_usage = COALESCE(NULLIF(form_usage, ''), 'general')
WHERE form_usage IS NULL OR form_usage = '';

-- Migration: expand form_usage to the current set (required_form, then session_report).
-- Only ONE re-creation of this constraint may exist in this file: an older, narrower
-- re-creation before this one fails on databases that already hold session_report forms.
-- (Session Reports Phase 2; see docs/plans/session-reports/session-reports.md)
UPDATE public.forms
SET form_usage = COALESCE(NULLIF(form_usage, ''), 'general')
WHERE form_usage IS NULL OR form_usage = '';

ALTER TABLE public.forms
  DROP CONSTRAINT IF EXISTS forms_form_usage_check,
  ADD CONSTRAINT forms_form_usage_check
    CHECK (form_usage IN ('general','waiting_list_intake','required_form','session_report'));

-- Deferred FK: Services.report_form_id -> public.forms(id) (added here because
-- public.forms is defined after public.Services in this file; see Services block above)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Services_report_form_id_fkey'
  ) THEN
    ALTER TABLE public."Services"
      ADD CONSTRAINT "Services_report_form_id_fkey" FOREIGN KEY (report_form_id) REFERENCES public.forms(id);
  END IF;
END $$;


CREATE INDEX IF NOT EXISTS forms_is_active_idx ON public.forms (org_id, is_active);
CREATE INDEX IF NOT EXISTS forms_form_usage_idx ON public.forms (org_id, form_usage);

-- -----------------------------------------------------------------
-- public.shared_form_blocks
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.shared_form_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  block_type text NOT NULL,
  name text NOT NULL,
  content_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NULL,
  CONSTRAINT shared_form_blocks_block_type_check CHECK (block_type IN ('question', 'text'))
);



CREATE INDEX IF NOT EXISTS shared_form_blocks_is_active_idx ON public.shared_form_blocks (org_id, is_active);
CREATE INDEX IF NOT EXISTS shared_form_blocks_block_type_idx ON public.shared_form_blocks (org_id, block_type);

-- -----------------------------------------------------------------
-- public.form_shared_block_links
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.form_shared_block_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  form_id uuid NOT NULL,
  shared_block_id uuid NOT NULL,
  section_id text NOT NULL,
  item_id text NOT NULL,
  schema_scope text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT form_shared_block_links_schema_scope_check CHECK (schema_scope IN ('draft', 'published')),
  CONSTRAINT form_shared_block_links_form_id_fkey FOREIGN KEY (form_id) REFERENCES public.forms(id) ON DELETE CASCADE,
  CONSTRAINT form_shared_block_links_shared_block_id_fkey FOREIGN KEY (shared_block_id) REFERENCES public.shared_form_blocks(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS form_shared_block_links_unique_form_item_scope
  ON public.form_shared_block_links (org_id, form_id, section_id, item_id, schema_scope);


UPDATE public.form_shared_block_links
SET schema_scope = 'draft'
WHERE schema_scope IS NULL;


DO $$
BEGIN
  ALTER TABLE public.form_shared_block_links
    DROP CONSTRAINT IF EXISTS form_shared_block_links_unique_form_item;
EXCEPTION
  WHEN undefined_object THEN
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS form_shared_block_links_form_idx ON public.form_shared_block_links (org_id, form_id);
CREATE INDEX IF NOT EXISTS form_shared_block_links_shared_block_idx ON public.form_shared_block_links (org_id, shared_block_id);
CREATE INDEX IF NOT EXISTS form_shared_block_links_scope_idx ON public.form_shared_block_links (org_id, schema_scope);

-- -----------------------------------------------------------------
-- public.form_submissions
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.form_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  form_id uuid NOT NULL,
  client_profile_id uuid NOT NULL,
  student_id uuid NULL,
  answers jsonb NOT NULL,
  alert_flags jsonb NULL,
  otp_metadata jsonb NOT NULL,
  submitted_by_guardian_id uuid NULL,
  source text NULL,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  locked_at timestamptz NULL,
  metadata jsonb NULL,
  CONSTRAINT form_submissions_form_id_fkey FOREIGN KEY (form_id) REFERENCES public.forms(id),
  CONSTRAINT form_submissions_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id),
  CONSTRAINT form_submissions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT form_submissions_submitted_by_guardian_id_fkey FOREIGN KEY (submitted_by_guardian_id) REFERENCES public.guardians(id),
  CONSTRAINT form_submissions_source_check CHECK (source IN ('web','whatsapp','internal','email','sms') OR source IS NULL)
);


CREATE INDEX IF NOT EXISTS form_submissions_form_id_idx
  ON public.form_submissions (org_id, form_id);

CREATE INDEX IF NOT EXISTS form_submissions_client_profile_id_idx
  ON public.form_submissions (org_id, client_profile_id);

CREATE INDEX IF NOT EXISTS form_submissions_student_id_idx
  ON public.form_submissions (org_id, student_id);

CREATE INDEX IF NOT EXISTS form_submissions_submitted_by_guardian_id_idx
  ON public.form_submissions (org_id, submitted_by_guardian_id) WHERE submitted_by_guardian_id IS NOT NULL;

-- Migration: add service_id to form_submissions for required-form compliance queries
ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS service_id uuid NULL REFERENCES public."Services"(id);

CREATE INDEX IF NOT EXISTS form_submissions_service_id_idx
  ON public.form_submissions (org_id, service_id) WHERE service_id IS NOT NULL;

-- Migration: session-report anchoring — lesson_participant_id, form_version, is_legacy
-- (Session Reports Phase 2; see docs/plans/session-reports/session-reports.md)
ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS lesson_participant_id uuid NULL
    REFERENCES public.lesson_participants(id);

ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS form_version int NULL;

ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS is_legacy boolean NOT NULL DEFAULT false;

-- A session report the office voided: kept with its answers, but it no longer documents the lesson.
-- The reason is in metadata.void_reason.
ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS voided_at timestamptz NULL;

ALTER TABLE public.form_submissions
  ADD COLUMN IF NOT EXISTS voided_by uuid NULL;

CREATE INDEX IF NOT EXISTS form_submissions_lesson_participant_id_idx
  ON public.form_submissions (org_id, lesson_participant_id)
  WHERE lesson_participant_id IS NOT NULL;

-- Enforce: at most one non-legacy report in force per lesson_participant_id (Invariant)
CREATE UNIQUE INDEX IF NOT EXISTS form_submissions_report_participant_uidx
  ON public.form_submissions (lesson_participant_id)
  WHERE lesson_participant_id IS NOT NULL AND is_legacy = false AND voided_at IS NULL;

-- Exact, database-side pagination for the session-reports pending queue.
-- Filtering documented participants before LIMIT/OFFSET keeps pages and
-- has_more counts stable even when most historical lessons are already reported.
CREATE OR REPLACE FUNCTION public.list_pending_session_reports(
  p_org_id uuid,
  p_instructor_employee_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS TABLE (
  lesson_participant_id uuid,
  participant_status text,
  student_id uuid,
  client_profile_id uuid,
  student_name text,
  lesson_instance_id uuid,
  lesson_datetime_start timestamptz,
  instructor_employee_id uuid,
  instructor_name text,
  service_id uuid,
  service_name text,
  total_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT
    lp.id,
    lp.participant_status,
    lp.student_id,
    lp.client_profile_id,
    NULLIF(trim(concat_ws(' ', cp.first_name, cp.last_name)), ''),
    li.id,
    li.datetime_start,
    li.instructor_employee_id,
    NULLIF(trim(concat_ws(' ', employee.first_name, employee.last_name)), ''),
    service.id,
    service.name,
    count(*) OVER () AS total_count
  FROM public.lesson_participants AS lp
  JOIN public.lesson_instances AS li
    ON li.id = lp.lesson_instance_id
   AND li.org_id = p_org_id
  JOIN public."Services" AS service
    ON service.id = li.service_id
   AND service.org_id = p_org_id
  JOIN public.client_profiles AS cp
    ON cp.id = lp.client_profile_id
   AND cp.org_id = p_org_id
  LEFT JOIN public."Employees" AS employee
    ON employee.id = li.instructor_employee_id
   AND employee.org_id = p_org_id
  WHERE lp.org_id = p_org_id
    AND lp.participant_status IN ('attended', 'scheduled')
    AND li.status <> 'cancelled'
    AND li.datetime_start <= now()
    AND service.report_form_id IS NOT NULL
    AND COALESCE(li.metadata -> 'import' ->> 'exclude_from_pending_reports', 'false') <> 'true'
    AND (
      p_instructor_employee_id IS NULL
      OR li.instructor_employee_id = p_instructor_employee_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.form_submissions AS report
      WHERE report.org_id = p_org_id
        AND report.lesson_participant_id = lp.id
        AND report.source = 'internal'
        AND report.is_legacy = false
        AND report.voided_at IS NULL
    )
  ORDER BY li.datetime_start DESC, lp.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0);
$function$;

-- Execute privileges: the "Function execute privileges" section at the end of this script.

-- -----------------------------------------------------------------
-- public.otp_challenges
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NOT NULL,
  student_id uuid NULL,
  channel text NOT NULL,
  destination text NOT NULL,
  token_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  expires_at timestamptz NOT NULL,
  verified_at timestamptz NULL,
  attempts int NOT NULL DEFAULT 0,
  ip text NULL,
  metadata jsonb NULL,
  CONSTRAINT otp_challenges_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id),
  CONSTRAINT otp_challenges_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT otp_challenges_channel_check CHECK (channel IN ('whatsapp','email')),
  CONSTRAINT otp_challenges_status_check CHECK (status IN ('pending','verified','expired','cancelled'))
);


CREATE INDEX IF NOT EXISTS otp_challenges_client_profile_id_idx
  ON public.otp_challenges (org_id, client_profile_id);

CREATE INDEX IF NOT EXISTS otp_challenges_student_id_idx
  ON public.otp_challenges (org_id, student_id);

CREATE INDEX IF NOT EXISTS otp_challenges_status_idx
  ON public.otp_challenges (org_id, status);

CREATE INDEX IF NOT EXISTS otp_challenges_expires_at_idx
  ON public.otp_challenges (org_id, expires_at);

-- -----------------------------------------------------------------
-- public.waiting_list_entries
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.waiting_list_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  client_profile_id uuid NOT NULL,
  student_id uuid NULL,
  desired_service_id uuid NOT NULL,
  preferred_days int[] NULL,
  preferred_times jsonb NULL,
  instructor_preferences uuid[] NULL,
  willing_to_pay_premium boolean NOT NULL DEFAULT false,
  priority_flag boolean NOT NULL DEFAULT false,
  priority_reason text NULL,
  notes text NULL,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  latest_submission_id uuid NULL,
  metadata jsonb NULL,
  -- What the person asks for: a regular place, offers of single lessons when a place opens, or both.
  seeks_regular_slot boolean NOT NULL DEFAULT true,
  accepts_one_off boolean NOT NULL DEFAULT false,
  -- Days and hours for the single lessons only. NULL: the same as preferred_days and preferred_times.
  one_off_days int[] NULL,
  one_off_times jsonb NULL,
  CONSTRAINT waiting_list_entries_client_profile_id_fkey FOREIGN KEY (client_profile_id) REFERENCES public.client_profiles(id),
  CONSTRAINT waiting_list_entries_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id),
  CONSTRAINT waiting_list_entries_latest_submission_id_fkey FOREIGN KEY (latest_submission_id) REFERENCES public.form_submissions(id),
  CONSTRAINT waiting_list_entries_desired_service_id_fkey FOREIGN KEY (desired_service_id) REFERENCES public."Services"(id),
  CONSTRAINT waiting_list_entries_status_check CHECK (status IN ('new','open','matched','closed'))
);


CREATE INDEX IF NOT EXISTS waiting_list_entries_client_profile_id_idx
  ON public.waiting_list_entries (org_id, client_profile_id);

CREATE INDEX IF NOT EXISTS waiting_list_entries_student_id_idx
  ON public.waiting_list_entries (org_id, student_id);

CREATE INDEX IF NOT EXISTS waiting_list_entries_status_idx
  ON public.waiting_list_entries (org_id, status);

CREATE INDEX IF NOT EXISTS waiting_list_entries_one_off_idx
  ON public.waiting_list_entries (org_id) WHERE accepts_one_off;

-- one_off_offer_contacts: who was called about a single free place, by whom, and what they answered.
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

DO $$
BEGIN
  UPDATE public.form_submissions fs
  SET client_profile_id = s.client_profile_id
  FROM public.students s
  WHERE fs.student_id = s.id
    AND fs.client_profile_id IS NULL;

  UPDATE public.otp_challenges oc
  SET client_profile_id = s.client_profile_id
  FROM public.students s
  WHERE oc.student_id = s.id
    AND oc.client_profile_id IS NULL;

  UPDATE public.waiting_list_entries wle
  SET client_profile_id = s.client_profile_id
  FROM public.students s
  WHERE wle.student_id = s.id
    AND wle.client_profile_id IS NULL;
EXCEPTION
  WHEN others THEN NULL;
END $$;




-- -----------------------------------------------------------------
-- public."Settings" (cross-feature configuration)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."Settings" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "key" text NOT NULL,
  "settings_value" jsonb NOT NULL,
  "metadata" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);


DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'Settings_key_key'
      AND conrelid = 'public."Settings"'::regclass
  ) THEN
    ALTER TABLE public."Settings" DROP CONSTRAINT "Settings_key_key";
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DROP INDEX IF EXISTS public."Settings_key_key";
DROP INDEX IF EXISTS public.settings_key_key;

CREATE UNIQUE INDEX IF NOT EXISTS settings_org_key_uidx
  ON public."Settings" ("org_id", "key");

INSERT INTO public."Settings" ("org_id", "key", "settings_value")
SELECT
  org.id,
  seed.key,
  seed.settings_value
FROM public.organizations org
CROSS JOIN (
  VALUES
    ('leave_policy', '{"holiday_rules":[]}'::jsonb)
) AS seed(key, settings_value)
ON CONFLICT ("org_id", "key") DO NOTHING;

-- -----------------------------------------------------------------
-- public."SettingsHistory" (dated settings: a version of a setting from a date)
-- -----------------------------------------------------------------
-- A setting that changes how money is computed is read as of the date it applies to, like a rate:
-- the version in force for a lesson is the latest one whose effective_date is on or before the
-- lesson's local date (api/_shared/dated-settings.js). Such a key lives only here, never in
-- "Settings". Written only by api/settings; one version per org, key and date.
-- An employee's own dated setting (the key leave_pay_method: how that employee's leave day is
-- valued, written by api/employee-leave) is a version with "employee_id" set; a version of the whole
-- organisation has employee_id NULL. The unique index is NULLS NOT DISTINCT, so one index covers
-- both and an upsert can name its conflict columns (migrations/0007).

CREATE TABLE IF NOT EXISTS public."SettingsHistory" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "key" text NOT NULL,
  "effective_date" date NOT NULL,
  "employee_id" uuid NULL,
  "settings_value" jsonb NOT NULL,
  "notes" text,
  "created_by" uuid NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "SettingsHistory_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES public."Employees"("id"),
  CONSTRAINT "SettingsHistory_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES auth.users("id") ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS settings_history_version_uidx
  ON public."SettingsHistory" ("org_id", "key", "employee_id", "effective_date") NULLS NOT DISTINCT;

-- A first version "since the beginning" (2000-01-01, as rates carried over from before rate
-- history) for each organisation that has no version of the key yet.
INSERT INTO public."SettingsHistory" ("org_id", "key", "effective_date", "settings_value", "notes")
SELECT
  org.id,
  seed.key,
  DATE '2000-01-01',
  -- A value still in "Settings" (migrations/0003 not applied yet) is the organisation's, not the default.
  COALESCE(
    (SELECT current."settings_value" FROM public."Settings" current
     WHERE current."org_id" = org.id AND current."key" = seed.key LIMIT 1),
    seed.settings_value
  ),
  NULL
FROM public.organizations org
CROSS JOIN (
  VALUES
    ('leave_pay_policy', '{"default_method":"legal","lookback_months":3,"fixed_rate_default":0}'::jsonb),
    ('instructor_earnings_policy', '{"attended":true,"no_show":true,"cancelled_student":false,"cancelled_clinic":false}'::jsonb),
    ('billing_consumption_policy', '{"attended":true,"no_show":false,"cancelled_student":false,"cancelled_clinic":false}'::jsonb),
    ('hmo_non_attendance_billing_policy', '"student_private_rate"'::jsonb)
) AS seed(key, settings_value)
WHERE NOT EXISTS (
  SELECT 1 FROM public."SettingsHistory" existing
  WHERE existing."org_id" = org.id AND existing."key" = seed.key
);

-- -----------------------------------------------------------------
-- public."Documents" (polymorphic file metadata)
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public."Documents" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "org_id" uuid NOT NULL REFERENCES public.organizations(id),
  "entity_type" text NOT NULL,
  "entity_id" uuid NOT NULL,
  "name" text NOT NULL,
  "original_name" text NOT NULL,
  "relevant_date" date,
  "expiration_date" date,
  "resolved" boolean DEFAULT false,
  "url" text,
  "path" text NOT NULL,
  "storage_provider" text,
  "uploaded_at" timestamptz NOT NULL DEFAULT now(),
  "uploaded_by" uuid,
  "definition_id" uuid,
  "definition_name" text,
  "size" bigint,
  "type" text,
  "hash" text,
  "metadata" jsonb
);


-- Drop entity_type CHECK constraint if it exists (moved to UI validation)
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'Documents'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) LIKE '%entity_type%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public."Documents" DROP CONSTRAINT IF EXISTS ' || quote_ident(constraint_name);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "Documents_entity_idx" ON public."Documents" ("org_id", "entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS "Documents_uploaded_at_idx" ON public."Documents" ("org_id", "uploaded_at");
CREATE INDEX IF NOT EXISTS "Documents_expiration_idx" ON public."Documents" ("org_id", "expiration_date") WHERE "expiration_date" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "Documents_hash_idx" ON public."Documents" ("org_id", "hash") WHERE "hash" IS NOT NULL;

CREATE OR REPLACE FUNCTION public.set_entity_updated_at_and_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = TG_TABLE_SCHEMA
        AND table_name = TG_TABLE_NAME
        AND column_name = 'updated_at'
    ) THEN
      NEW.updated_at := now();
    END IF;

    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = TG_TABLE_SCHEMA
        AND table_name = TG_TABLE_NAME
        AND column_name = 'version'
    ) THEN
      NEW.version := COALESCE(OLD.version, 0) + 1;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_audit_log_expiry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  base_timestamp timestamptz;
BEGIN
  base_timestamp := COALESCE(NEW.created_at, now());
  NEW.created_at := base_timestamp;

  IF NEW.expires_at IS NULL THEN
    -- The Privacy Protection (Data Security) Regulations, reg. 10: the access record is kept for at
    -- least 24 months. Critical events are kept 7 years. purge_expired_audit_log deletes the rest.
    NEW.expires_at := CASE COALESCE(NEW.retention_category, 'standard')
      WHEN 'critical' THEN base_timestamp + interval '7 years'
      ELSE base_timestamp + interval '24 months'
    END;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_lesson_instance_with_participants(
  p_org_id uuid,
  p_instance_id uuid,
  p_actor_user_id uuid,
  p_expected_version integer DEFAULT NULL,
  p_documentation_status text DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  instance_version integer,
  instance_metadata jsonb,
  cancelled_participant_ids uuid[],
  attended_participants jsonb,
  cancelled_participant_audit_rows jsonb,
  instance_before_state jsonb,
  instance_after_state jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_instance public.lesson_instances%ROWTYPE;
  v_now timestamptz := now();
  v_base_metadata jsonb := '{}'::jsonb;
  v_next_snapshots jsonb := '{}'::jsonb;
  v_attended_participants jsonb := '[]'::jsonb;
  v_cancelled_participant_ids uuid[] := ARRAY[]::uuid[];
  v_cancelled_participant_audit_rows jsonb := '[]'::jsonb;
  v_billing_policy jsonb := '{"attended":true,"no_show":false,"cancelled_student":false,"cancelled_clinic":false}'::jsonb;
  v_instance_before_state jsonb := NULL;
  v_instance_after_state jsonb := NULL;
BEGIN
  SELECT *
  INTO v_instance
  FROM public.lesson_instances
  WHERE id = p_instance_id
    AND org_id = p_org_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      'not_found'::text,
      NULL::integer,
      NULL::jsonb,
      ARRAY[]::uuid[],
      '[]'::jsonb,
      '[]'::jsonb,
      NULL::jsonb,
      NULL::jsonb;
    RETURN;
  END IF;

  v_instance_before_state := to_jsonb(v_instance);

  IF p_expected_version IS NOT NULL
    AND COALESCE(v_instance.version, 1) <> p_expected_version THEN
    RETURN QUERY
    SELECT
      'version_conflict'::text,
      COALESCE(v_instance.version, 1)::integer,
      COALESCE(v_instance.metadata, '{}'::jsonb),
      ARRAY[]::uuid[],
      '[]'::jsonb,
      '[]'::jsonb,
      v_instance_before_state,
      v_instance_before_state;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.lesson_participants
  WHERE lesson_instance_id = p_instance_id
    AND org_id = p_org_id
  FOR UPDATE;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', participant.id,
        'name', COALESCE(
          NULLIF(trim(concat_ws(' ',
            cp.first_name,
            cp.middle_name,
            cp.last_name
          )), ''),
          NULLIF(trim(concat_ws(' ',
            scp.first_name,
            scp.middle_name,
            scp.last_name
          )), ''),
          'לקוח/ה'
        )
      )
    ),
    '[]'::jsonb
  )
  INTO v_attended_participants
  FROM public.lesson_participants participant
  LEFT JOIN public.client_profiles cp
    ON cp.id = participant.client_profile_id
  LEFT JOIN public.students student
    ON student.id = participant.student_id
  LEFT JOIN public.client_profiles scp
    ON scp.id = student.client_profile_id
  WHERE participant.lesson_instance_id = p_instance_id
    AND participant.org_id = p_org_id
    AND participant.participant_status = 'attended';

  IF jsonb_array_length(v_attended_participants) > 0 THEN
    RETURN QUERY
    SELECT
      'attended_conflict'::text,
      COALESCE(v_instance.version, 1)::integer,
      COALESCE(v_instance.metadata, '{}'::jsonb),
      ARRAY[]::uuid[],
      v_attended_participants,
      '[]'::jsonb,
      v_instance_before_state,
      v_instance_before_state;
    RETURN;
  END IF;

  v_base_metadata := COALESCE(v_instance.metadata, '{}'::jsonb);

  -- The policy version in force on the lesson's local date (dated setting, api/_shared/dated-settings.js).
  SELECT settings_value
  INTO v_billing_policy
  FROM public."SettingsHistory"
  WHERE "org_id" = p_org_id
    AND key = 'billing_consumption_policy'
    AND employee_id IS NULL
    AND effective_date <= (v_instance.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
  ORDER BY effective_date DESC, created_at DESC
  LIMIT 1;

  IF v_billing_policy IS NULL THEN
    v_billing_policy := '{"attended":true,"no_show":false,"cancelled_student":false,"cancelled_clinic":false}'::jsonb;
  END IF;


  WITH participants_before AS (
    SELECT
      participant.id,
      to_jsonb(participant.*) AS before_state
    FROM public.lesson_participants participant
    WHERE participant.lesson_instance_id = p_instance_id
      AND participant.org_id = p_org_id
      AND participant.participant_status = 'scheduled'
    FOR UPDATE
  ),
  updated_participants AS (
    UPDATE public.lesson_participants participant
    SET
      participant_status = 'cancelled_clinic',
      attendance_confirmed_at = v_now,
      attendance_confirmed_by = p_actor_user_id,
      updated_by = p_actor_user_id,
      metadata = COALESCE(participant.metadata, '{}'::jsonb)
        || jsonb_build_object(
          'workflow',
          COALESCE(COALESCE(participant.metadata, '{}'::jsonb)->'workflow', '{}'::jsonb)
            || jsonb_build_object(
              'instructor_compensation',
              COALESCE(COALESCE(participant.metadata, '{}'::jsonb)->'workflow'->'instructor_compensation', '{}'::jsonb)
                || jsonb_build_object(
                  -- No stored decision: the earnings policy in force on the lesson's date decides.
                  'decision', 'unknown',
                  'decided_at', v_now,
                  'decided_by', p_actor_user_id,
                  'reason', 'instance_cancelled'
                )
            )
        )
    WHERE participant.id IN (SELECT participants_before.id FROM participants_before)
    RETURNING participant.id, to_jsonb(participant.*) AS after_state
  )
  SELECT
    COALESCE(array_agg(updated_participants.id), ARRAY[]::uuid[]),
    COALESCE(
      jsonb_object_agg(
        updated_participants.id::text,
        jsonb_build_object(
          'evaluated_at', v_now,
          'participant_status', 'cancelled_clinic',
          'billing_consumption_policy', v_billing_policy
        )
      ),
      '{}'::jsonb
    ),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'participant_id', updated_participants.id,
          'before_state', participants_before.before_state,
          'after_state', updated_participants.after_state
        )
      ),
      '[]'::jsonb
    )
  INTO v_cancelled_participant_ids, v_next_snapshots, v_cancelled_participant_audit_rows
  FROM updated_participants
  JOIN participants_before
    ON participants_before.id = updated_participants.id;

  UPDATE public.lesson_instances instance
  SET
    status = 'cancelled',
    documentation_status = COALESCE(NULLIF(trim(p_documentation_status), ''), instance.documentation_status),
    metadata = v_base_metadata
      || jsonb_build_object(
        'attendance_resolution_snapshots',
        COALESCE(v_base_metadata->'attendance_resolution_snapshots', '{}'::jsonb) || v_next_snapshots
      ),
    updated_by = p_actor_user_id
  WHERE instance.id = p_instance_id
    AND instance.org_id = p_org_id
  RETURNING instance.version, instance.metadata, to_jsonb(instance.*)
  INTO instance_version, instance_metadata, v_instance_after_state;

  outcome := 'cancelled';
  cancelled_participant_ids := COALESCE(v_cancelled_participant_ids, ARRAY[]::uuid[]);
  attended_participants := '[]'::jsonb;
  cancelled_participant_audit_rows := COALESCE(v_cancelled_participant_audit_rows, '[]'::jsonb);
  instance_before_state := v_instance_before_state;
  instance_after_state := COALESCE(v_instance_after_state, v_instance_before_state);
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_lesson_instance_with_participants(
  p_org_id uuid,
  p_instance_id uuid,
  p_actor_user_id uuid,
  p_expected_version integer DEFAULT NULL,
  p_documentation_status text DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  instance_version integer,
  instance_metadata jsonb,
  promoted_participant_ids uuid[],
  promoted_participant_audit_rows jsonb,
  instance_before_state jsonb,
  instance_after_state jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_instance public.lesson_instances%ROWTYPE;
  v_now timestamptz := now();
  v_base_metadata jsonb := '{}'::jsonb;
  v_next_snapshots jsonb := '{}'::jsonb;
  v_promoted_participant_ids uuid[] := ARRAY[]::uuid[];
  v_promoted_participant_audit_rows jsonb := '[]'::jsonb;
  v_billing_policy jsonb := '{"attended":true,"no_show":false,"cancelled_student":false,"cancelled_clinic":false}'::jsonb;
  v_instance_before_state jsonb := NULL;
  v_instance_after_state jsonb := NULL;
BEGIN
  SELECT *
  INTO v_instance
  FROM public.lesson_instances
  WHERE id = p_instance_id
    AND org_id = p_org_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT
      'not_found'::text,
      NULL::integer,
      NULL::jsonb,
      ARRAY[]::uuid[],
      '[]'::jsonb,
      NULL::jsonb,
      NULL::jsonb;
    RETURN;
  END IF;

  v_instance_before_state := to_jsonb(v_instance);

  IF p_expected_version IS NOT NULL
    AND COALESCE(v_instance.version, 1) <> p_expected_version THEN
    RETURN QUERY
    SELECT
      'version_conflict'::text,
      COALESCE(v_instance.version, 1)::integer,
      COALESCE(v_instance.metadata, '{}'::jsonb),
      ARRAY[]::uuid[],
      '[]'::jsonb,
      v_instance_before_state,
      v_instance_before_state;
    RETURN;
  END IF;

  PERFORM 1
  FROM public.lesson_participants
  WHERE lesson_instance_id = p_instance_id
    AND org_id = p_org_id
  FOR UPDATE;

  v_base_metadata := COALESCE(v_instance.metadata, '{}'::jsonb);

  -- The policy version in force on the lesson's local date (dated setting, api/_shared/dated-settings.js).
  SELECT settings_value
  INTO v_billing_policy
  FROM public."SettingsHistory"
  WHERE "org_id" = p_org_id
    AND key = 'billing_consumption_policy'
    AND employee_id IS NULL
    AND effective_date <= (v_instance.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
  ORDER BY effective_date DESC, created_at DESC
  LIMIT 1;

  IF v_billing_policy IS NULL THEN
    v_billing_policy := '{"attended":true,"no_show":false,"cancelled_student":false,"cancelled_clinic":false}'::jsonb;
  END IF;


  WITH participants_before AS (
    SELECT
      participant.id,
      to_jsonb(participant.*) AS before_state
    FROM public.lesson_participants participant
    WHERE participant.lesson_instance_id = p_instance_id
      AND participant.org_id = p_org_id
      AND participant.participant_status = 'scheduled'
    FOR UPDATE
  ),
  updated_participants AS (
    UPDATE public.lesson_participants participant
    SET
      participant_status = 'attended',
      attendance_confirmed_at = COALESCE(participant.attendance_confirmed_at, v_now),
      attendance_confirmed_by = COALESCE(participant.attendance_confirmed_by, p_actor_user_id),
      updated_by = p_actor_user_id,
      metadata = COALESCE(participant.metadata, '{}'::jsonb)
        || jsonb_build_object(
          'workflow',
          COALESCE(COALESCE(participant.metadata, '{}'::jsonb)->'workflow', '{}'::jsonb)
            || jsonb_build_object(
              'instructor_compensation',
              COALESCE(COALESCE(participant.metadata, '{}'::jsonb)->'workflow'->'instructor_compensation', '{}'::jsonb)
                || jsonb_build_object(
                  -- No stored decision: the earnings policy in force on the lesson's date decides.
                  'decision', 'unknown',
                  'decided_at', v_now,
                  'decided_by', p_actor_user_id,
                  'reason', 'attended'
                )
            )
        )
    WHERE participant.id IN (SELECT participants_before.id FROM participants_before)
    RETURNING participant.id, to_jsonb(participant.*) AS after_state
  )
  SELECT
    COALESCE(array_agg(updated_participants.id), ARRAY[]::uuid[]),
    COALESCE(
      jsonb_object_agg(
        updated_participants.id::text,
        jsonb_build_object(
          'evaluated_at', v_now,
          'participant_status', 'attended',
          'billing_consumption_policy', v_billing_policy
        )
      ),
      '{}'::jsonb
    ),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'participant_id', updated_participants.id,
          'before_state', participants_before.before_state,
          'after_state', updated_participants.after_state
        )
      ),
      '[]'::jsonb
    )
  INTO v_promoted_participant_ids, v_next_snapshots, v_promoted_participant_audit_rows
  FROM updated_participants
  JOIN participants_before
    ON participants_before.id = updated_participants.id;

  UPDATE public.lesson_instances instance
  SET
    status = 'completed',
    documentation_status = COALESCE(NULLIF(trim(p_documentation_status), ''), instance.documentation_status),
    metadata = v_base_metadata
      || jsonb_build_object(
        'attendance_resolution_snapshots',
        COALESCE(v_base_metadata->'attendance_resolution_snapshots', '{}'::jsonb) || v_next_snapshots
      ),
    updated_by = p_actor_user_id
  WHERE instance.id = p_instance_id
    AND instance.org_id = p_org_id
  RETURNING instance.version, instance.metadata, to_jsonb(instance.*)
  INTO instance_version, instance_metadata, v_instance_after_state;

  outcome := 'completed';
  promoted_participant_ids := COALESCE(v_promoted_participant_ids, ARRAY[]::uuid[]);
  promoted_participant_audit_rows := COALESCE(v_promoted_participant_audit_rows, '[]'::jsonb);
  instance_before_state := v_instance_before_state;
  instance_after_state := COALESCE(v_instance_after_state, v_instance_before_state);
  RETURN NEXT;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_employee_attendance_records_set_updated_at_version'
      AND tgrelid = 'public.employee_attendance_records'::regclass
  ) THEN
    CREATE TRIGGER trg_employee_attendance_records_set_updated_at_version
      BEFORE UPDATE ON public.employee_attendance_records
      FOR EACH ROW
      EXECUTE FUNCTION public.set_entity_updated_at_and_version();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_finance_corrections_set_updated_at_version'
      AND tgrelid = 'public.finance_corrections'::regclass
  ) THEN
    CREATE TRIGGER trg_finance_corrections_set_updated_at_version
      BEFORE UPDATE ON public.finance_corrections
      FOR EACH ROW
      EXECUTE FUNCTION public.set_entity_updated_at_and_version();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_lesson_instances_set_updated_at_version'
      AND tgrelid = 'public.lesson_instances'::regclass
  ) THEN
    CREATE TRIGGER trg_lesson_instances_set_updated_at_version
      BEFORE UPDATE ON public.lesson_instances
      FOR EACH ROW
      EXECUTE FUNCTION public.set_entity_updated_at_and_version();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_lesson_participants_set_updated_at_version'
      AND tgrelid = 'public.lesson_participants'::regclass
  ) THEN
    CREATE TRIGGER trg_lesson_participants_set_updated_at_version
      BEFORE UPDATE ON public.lesson_participants
      FOR EACH ROW
      EXECUTE FUNCTION public.set_entity_updated_at_and_version();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_audit_log_set_expiry'
      AND tgrelid = 'public.audit_log'::regclass
  ) THEN
    CREATE TRIGGER trg_audit_log_set_expiry
      BEFORE INSERT ON public.audit_log
      FOR EACH ROW
      EXECUTE FUNCTION public.set_audit_log_expiry();
  END IF;
END $$;

-- =================================================================
-- public.history_log (owner decisions 13 and 2026-12-22)
-- =================================================================
-- The detailed history of entities, for the system itself: every tracked change of a lesson, a
-- participant, an HMO authorization, a client's dated settings, a recurring template, a session
-- report, the pay facts (non-lesson hours, bonuses and deductions, leave requests, manual leave
-- balance adjustments) and the fields of an HMO submission line that change in place (the client's
-- charge after a rejection, the closing). Tables that already keep a row per change (prices,
-- rates, settings, the ledger, HMO month closures) are not tracked. Only record_history writes it,
-- from triggers in the same transaction as the change, so no write path can skip it. The history of a
-- client is deleted with the client (delete_expired_client), and nothing else expires it. audit_log is a different record: who did what, for usage and terms-of-use review,
-- with no student data.
--   * entity_table / entity_id: the changed row; entity_id stays when that row is deleted.
--   * related_ids: the lessons, participants, students, client profiles and employees of the change,
--     before and after it, so a lesson's history also finds a participant that moved in or out of it.
--   * old_values / new_values hold only the tracked fields (the trigger's arguments). A dotted
--     argument names a key inside a jsonb column: 'metadata.notes'.
--   * Append-only: protect_log_rows refuses an update and a delete, except deleting an org's rows
--     in an org purge or a restore (the x-reinex-log-delete header).
--   * "who changed" is mandatory: changed_by (a user id) or changed_by_system (a code for a change
--     the system made by itself, such as 'restore' or 'migration:0017_history_log'). record_history
--     reads it from, in order: the signed-in user (auth.uid()); the x-reinex-actor request header,
--     accepted only from the service role, which api/_shared/history-actor.js sends; the
--     reinex.actor setting (set_config) for SQL run directly. A tracked change with none of them
--     fails. 'unrecorded' marks rows from before the rule.
--   * request_id: the x-reinex-request-id header (the API invocation) or the reinex.request_id
--     setting, so the rows one action wrote group together.
-- changed_by has no foreign key: checking it would need auth.users.

CREATE TABLE IF NOT EXISTS public.history_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  entity_table text NOT NULL,
  entity_id uuid NOT NULL,
  operation text NOT NULL,
  related_ids uuid[] NOT NULL DEFAULT '{}',
  changed_fields text[] NOT NULL DEFAULT '{}',
  old_values jsonb NULL,
  new_values jsonb NULL,
  changed_by uuid NULL,
  changed_by_system text NULL,
  request_id text NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT history_log_actor_check CHECK (num_nonnulls(changed_by, changed_by_system) = 1)
);

DO $$
BEGIN
  ALTER TABLE public.history_log DROP CONSTRAINT IF EXISTS history_log_entity_table_check;
  ALTER TABLE public.history_log ADD CONSTRAINT history_log_entity_table_check
    CHECK (entity_table IN (
      'lesson_instances', 'lesson_participants', 'hmo_authorizations', 'client_settings_history',
      'lesson_templates', 'form_submissions', 'insurance_submissions', 'employee_attendance_records',
      'finance_corrections', 'employee_leave_entries', 'employee_leave_balance_events'
    ));
  ALTER TABLE public.history_log DROP CONSTRAINT IF EXISTS history_log_operation_check;
  ALTER TABLE public.history_log ADD CONSTRAINT history_log_operation_check
    CHECK (operation IN ('insert', 'update', 'delete'));
END $$;

CREATE INDEX IF NOT EXISTS history_log_entity_idx
  ON public.history_log (org_id, entity_table, entity_id, changed_at);
CREATE INDEX IF NOT EXISTS history_log_related_idx
  ON public.history_log USING gin (related_ids);
CREATE INDEX IF NOT EXISTS history_log_request_idx
  ON public.history_log (org_id, request_id) WHERE request_id IS NOT NULL;

-- Reads an actor value: 'user:<uuid>' or 'system:<code>'. NULL when it is neither.
CREATE OR REPLACE FUNCTION public.parse_history_actor(p_value text, OUT user_id uuid, OUT system_code text)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
BEGIN
  IF p_value ~* '^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    user_id := substr(p_value, 6)::uuid;
  ELSIF p_value ~ '^system:[a-z0-9_.:-]{1,80}$' THEN
    system_code := substr(p_value, 8);
  END IF;
END;
$$;

-- The tracked fields are the trigger's arguments. Runs as the writer, as the other triggers here.
-- It reads nothing outside the changed row and the request, so recording a change fails only when
-- no actor is known.
CREATE OR REPLACE FUNCTION public.record_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_old jsonb := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) ELSE NULL END;
  v_new jsonb := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) ELSE NULL END;
  v_row jsonb := COALESCE(v_new, v_old);
  v_fields text[] := TG_ARGV;
  v_changed text[] := '{}';
  v_old_values jsonb := NULL;
  v_new_values jsonb := NULL;
  v_related uuid[];
  v_related_keys text[] := ARRAY['lesson_instance_id', 'lesson_participant_id', 'student_id', 'client_profile_id', 'employee_id', 'instructor_employee_id'];
  v_field text;
  v_headers json;
  v_user uuid := auth.uid();
  v_system text;
  v_request text;
BEGIN
  FOREACH v_field IN ARRAY v_fields LOOP
    IF TG_OP <> 'UPDATE'
      OR (v_old #> string_to_array(v_field, '.')) IS DISTINCT FROM (v_new #> string_to_array(v_field, '.')) THEN
      v_changed := v_changed || v_field;
    END IF;
  END LOOP;
  IF TG_OP = 'UPDATE' AND cardinality(v_changed) = 0 THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_headers := NULLIF(current_setting('request.headers', true), '')::json;
  EXCEPTION WHEN others THEN
    v_headers := NULL;
  END;

  IF v_user IS NULL AND auth.role() = 'service_role' THEN
    SELECT a.user_id, a.system_code INTO v_user, v_system
    FROM public.parse_history_actor(v_headers ->> 'x-reinex-actor') AS a;
  END IF;
  IF v_user IS NULL AND v_system IS NULL THEN
    SELECT a.user_id, a.system_code INTO v_user, v_system
    FROM public.parse_history_actor(NULLIF(current_setting('reinex.actor', true), '')) AS a;
  END IF;
  IF v_user IS NULL AND v_system IS NULL THEN
    RAISE EXCEPTION 'history_actor_missing: % on % has no actor', TG_OP, TG_TABLE_NAME
      USING HINT = 'Write through api/_shared/history-actor.js, or set_config(''reinex.actor'', ''system:<code>'', true).';
  END IF;

  v_request := left(COALESCE(
    NULLIF(v_headers ->> 'x-reinex-request-id', ''),
    NULLIF(current_setting('reinex.request_id', true), '')
  ), 120);

  IF v_old IS NOT NULL THEN
    SELECT jsonb_object_agg(f, v_old #> string_to_array(f, '.')) INTO v_old_values FROM unnest(v_fields) AS f;
  END IF;
  IF v_new IS NOT NULL THEN
    SELECT jsonb_object_agg(f, v_new #> string_to_array(f, '.')) INTO v_new_values FROM unnest(v_fields) AS f;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT v::uuid), '{}') INTO v_related
  FROM (
    SELECT v_old ->> k AS v FROM unnest(v_related_keys) AS k
    UNION ALL
    SELECT v_new ->> k FROM unnest(v_related_keys) AS k
  ) AS ids
  WHERE v IS NOT NULL AND v <> '';

  INSERT INTO public.history_log (
    org_id, entity_table, entity_id, operation, related_ids,
    changed_fields, old_values, new_values, changed_by, changed_by_system, request_id
  ) VALUES (
    (v_row ->> 'org_id')::uuid,
    TG_TABLE_NAME,
    (v_row ->> 'id')::uuid,
    lower(TG_OP),
    v_related,
    v_changed,
    v_old_values,
    v_new_values,
    v_user,
    CASE WHEN v_user IS NULL THEN v_system END,
    v_request
  );
  RETURN NULL;
END;
$$;

-- CREATE OR REPLACE: a change to the tracked fields reaches a database that has the trigger.
CREATE OR REPLACE TRIGGER trg_lesson_instances_history
  AFTER INSERT OR UPDATE OR DELETE ON public.lesson_instances
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history(
    'datetime_start', 'duration_minutes', 'instructor_employee_id', 'service_id', 'status',
    'template_id', 'created_source', 'metadata'
  );

CREATE OR REPLACE TRIGGER trg_lesson_participants_history
  AFTER INSERT OR UPDATE OR DELETE ON public.lesson_participants
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history(
    'participant_status', 'lesson_instance_id', 'student_id', 'client_profile_id',
    'charge_waived_at', 'charge_waiver_reason', 'agreed_price_agorot', 'reminder_sent', 'reminder_seen'
  );

CREATE OR REPLACE TRIGGER trg_hmo_authorizations_history
  AFTER INSERT OR UPDATE OR DELETE ON public.hmo_authorizations
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history(
    'student_id', 'service_id', 'provider_track_id', 'authorized_lessons', 'valid_from', 'expires_at',
    'covered_customer_charge_amount', 'covered_insurer_claim_amount', 'post_coverage_policy',
    'post_coverage_customer_charge_amount', 'customer_charge_amount_override',
    'insurer_claim_amount_override', 'contracted_rate_amount', 'status'
  );

CREATE OR REPLACE TRIGGER trg_client_settings_history_history
  AFTER INSERT OR UPDATE OR DELETE ON public.client_settings_history
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history('setting_key', 'effective_date', 'settings_value');

-- A recurring template is edited in place; its history says who moved it and when.
CREATE OR REPLACE TRIGGER trg_lesson_templates_history
  AFTER INSERT OR UPDATE OR DELETE ON public.lesson_templates
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history(
    'student_id', 'instructor_employee_id', 'service_id', 'day_of_week', 'time_of_day',
    'duration_minutes', 'valid_from', 'valid_until', 'price_override', 'is_active'
  );

-- A session report (a submission of a lesson participant) can be edited after it was submitted.
-- The submission itself is its row (submitted_at); the edits and a deletion are recorded, and the
-- first edit's old_values hold the answers as submitted.
CREATE OR REPLACE TRIGGER trg_session_reports_history
  AFTER UPDATE OR DELETE ON public.form_submissions
  FOR EACH ROW
  WHEN (OLD.lesson_participant_id IS NOT NULL)
  EXECUTE FUNCTION public.record_history('answers', 'metadata.notes', 'reviewed_by', 'reviewed_at', 'locked_at');

-- A submission line records its submission, voiding, rejection and resolution with who and when in
-- its own columns. Only the fields that can change again are tracked.
CREATE OR REPLACE TRIGGER trg_insurance_submissions_history
  AFTER UPDATE ON public.insurance_submissions
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history('client_charge', 'resolution', 'resolution_note');

-- Pay facts are edited and deleted in place, and pay is computed from them live.
CREATE OR REPLACE TRIGGER trg_employee_attendance_records_history
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_attendance_records
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history('employee_id', 'attendance_date', 'status', 'other_minutes', 'notes');

CREATE OR REPLACE TRIGGER trg_finance_corrections_history
  AFTER INSERT OR UPDATE OR DELETE ON public.finance_corrections
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history('employee_id', 'correction_type', 'amount', 'effective_date', 'notes');

CREATE OR REPLACE TRIGGER trg_employee_leave_entries_history
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_leave_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.record_history(
    'employee_id', 'leave_type', 'status', 'duration_mode', 'half_day_part', 'start_date', 'end_date',
    'reason', 'notes', 'approved_by'
  );

-- Usage rows are rebuilt from the leave request on every save (employee_leave_days likewise), so
-- only the manual balance rows are tracked.
CREATE OR REPLACE TRIGGER trg_employee_leave_balance_events_history_insert
  AFTER INSERT ON public.employee_leave_balance_events
  FOR EACH ROW
  WHEN (NEW.event_type <> 'usage')
  EXECUTE FUNCTION public.record_history('employee_id', 'event_type', 'leave_type', 'quantity_days', 'effective_date', 'notes');

CREATE OR REPLACE TRIGGER trg_employee_leave_balance_events_history_change
  AFTER UPDATE OR DELETE ON public.employee_leave_balance_events
  FOR EACH ROW
  WHEN (OLD.event_type <> 'usage')
  EXECUTE FUNCTION public.record_history('employee_id', 'event_type', 'leave_type', 'quantity_days', 'effective_date', 'notes');

-- =================================================================
-- audit_log and history_log are append-only
-- =================================================================
-- The Privacy Protection (Data Security) Regulations, reg. 10, require the access record to be
-- protected from change. protect_log_rows refuses an update and a delete on both tables, except:
--   * the reinex.log_maintenance setting (purge_expired_audit_log and migrations set it);
--   * the foreign key's ON DELETE SET NULL on audit_log.org_id;
--   * deleting history_log rows with the x-reinex-log-delete header 'org_purge' or 'restore', sent
--     only from the service role by the org purge and the restore (they replace an org's data).
CREATE OR REPLACE FUNCTION public.protect_log_rows()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_headers json;
BEGIN
  IF current_setting('reinex.log_maintenance', true) = 'on' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'audit_log' AND NEW.org_id IS NULL
    AND (to_jsonb(NEW) - 'org_id') = (to_jsonb(OLD) - 'org_id') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'history_log' AND auth.role() = 'service_role' THEN
    BEGIN
      v_headers := NULLIF(current_setting('request.headers', true), '')::json;
    EXCEPTION WHEN others THEN
      v_headers := NULL;
    END;
    IF v_headers ->> 'x-reinex-log-delete' IN ('org_purge', 'restore') THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'log_append_only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$$;

CREATE OR REPLACE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_log_rows();

CREATE OR REPLACE TRIGGER trg_history_log_append_only
  BEFORE UPDATE OR DELETE ON public.history_log
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_log_rows();

-- Deletes up to p_limit rows of one org from one table; returns how many. The org purge
-- (api/org-purge/execute-phases.js) repeats it, so no single statement reaches the statement timeout.
CREATE OR REPLACE FUNCTION public.purge_org_rows(p_table text, p_org_column text, p_org_id uuid, p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  EXECUTE format(
    'DELETE FROM public.%1$I WHERE ctid = ANY (ARRAY(SELECT ctid FROM public.%1$I WHERE %2$I = $1 LIMIT $2))',
    p_table, p_org_column
  ) USING p_org_id, p_limit;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Deletes the audit_log rows past their expiry (set_audit_log_expiry). The nightly job
-- (api/backup) calls it.
CREATE OR REPLACE FUNCTION public.purge_expired_audit_log()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM set_config('reinex.log_maintenance', 'on', true);
  DELETE FROM public.audit_log WHERE expires_at < now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('reinex.log_maintenance', 'off', true);
  RETURN v_count;
END;
$$;

-- =================================================================
-- Tenant Public Domain Tables — RLS + Diagnostics
-- =================================================================

-- Add indexes for payroll tables
CREATE INDEX IF NOT EXISTS "RateHistory_employee_service_idx" ON public."RateHistory" ("org_id", "employee_id", "service_id", "effective_date");
CREATE INDEX IF NOT EXISTS hmo_providers_is_active_idx ON public.hmo_providers (org_id, is_active);
CREATE INDEX IF NOT EXISTS hmo_provider_tracks_is_active_idx ON public.hmo_provider_tracks (org_id, is_active);
CREATE INDEX IF NOT EXISTS hmo_authorizations_status_idx ON public.hmo_authorizations (org_id, status);
CREATE INDEX IF NOT EXISTS employee_leave_entries_status_idx ON public.employee_leave_entries (org_id, status);
CREATE INDEX IF NOT EXISTS employee_leave_days_date_idx ON public.employee_leave_days (org_id, leave_date);
CREATE INDEX IF NOT EXISTS finance_corrections_type_idx ON public.finance_corrections (org_id, correction_type);

-- get_public_base_tables()
-- Returns all BASE TABLE names from the public schema via SECURITY DEFINER,
-- so backend RPC callers do not depend on direct information_schema exposure.
CREATE OR REPLACE FUNCTION public.get_public_base_tables()
RETURNS TABLE(table_name text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT table_name::text
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_type = 'BASE TABLE';
$$;

-- Setup flags of the days when each customer had a database of their own.
ALTER TABLE public.organizations DROP COLUMN IF EXISTS setup_completed;
ALTER TABLE public.organizations DROP COLUMN IF EXISTS verified_at;

-- When the org was purged (api/org-purge, the tombstone). A purged org gets no new backups, and its
-- last backups are deleted 30 days after this time (owner decision 2026-12-17).
ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS purged_at timestamptz NULL;

-- Enable RLS on control tables
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.permission_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.active_routing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

-- profiles: a signed-in user reads their own row. It is the only policy of the schema (the rest of the
-- data goes through the API): see "Browser role access" at the end of this script.
DROP POLICY IF EXISTS "profiles_select" ON public.profiles;
CREATE POLICY "profiles_select"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (id = auth.uid());

-- -----------------------------------------------------------------
-- FK migrations: created_by → auth.users(id) ON DELETE SET NULL
-- (runtime guard for existing databases; CREATE TABLE blocks already
--  include the inline FK for greenfield installs; NOT VALID skips
--  scanning existing rows for safety)
-- -----------------------------------------------------------------

DO $$
BEGIN
  ALTER TABLE public.organizations ALTER COLUMN created_by DROP NOT NULL;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'organizations_created_by_fkey') THEN
    ALTER TABLE public.organizations
      ADD CONSTRAINT organizations_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'active_routing_created_by_fkey') THEN
    ALTER TABLE public.active_routing
      ADD CONSTRAINT active_routing_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_attendance_records_created_by_fkey') THEN
    ALTER TABLE public.employee_attendance_records
      ADD CONSTRAINT employee_attendance_records_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_leave_entries_created_by_fkey') THEN
    ALTER TABLE public.employee_leave_entries
      ADD CONSTRAINT employee_leave_entries_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'employee_leave_balance_events_created_by_fkey') THEN
    ALTER TABLE public.employee_leave_balance_events
      ADD CONSTRAINT employee_leave_balance_events_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'finance_corrections_created_by_fkey') THEN
    ALTER TABLE public.finance_corrections
      ADD CONSTRAINT finance_corrections_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'lesson_instances_created_by_fkey') THEN
    ALTER TABLE public.lesson_instances
      ADD CONSTRAINT lesson_instances_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.forms ALTER COLUMN created_by DROP NOT NULL;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'forms_created_by_fkey') THEN
    ALTER TABLE public.forms
      ADD CONSTRAINT forms_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE public.shared_form_blocks ALTER COLUMN created_by DROP NOT NULL;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shared_form_blocks_created_by_fkey') THEN
    ALTER TABLE public.shared_form_blocks
      ADD CONSTRAINT shared_form_blocks_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
  END IF;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN insufficient_privilege THEN NULL;
END $$;

-- Enable RLS on all tables (both domain and payroll)
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guardians ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_guardians ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Employees" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Services" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."RateHistory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hmo_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hmo_provider_tracks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hmo_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_leave_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_leave_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_leave_balance_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instructor_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instructor_service_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_template_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_template_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lesson_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instructor_breaks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instructor_break_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_form_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_shared_block_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waiting_list_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_off_offer_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SettingsHistory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_settings_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_price_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hmo_track_price_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.insurance_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hmo_month_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.history_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Documents" ENABLE ROW LEVEL SECURITY;

-- Canonical permission registry rows (idempotent, non-destructive)
INSERT INTO public.permission_registry (
  permission_key,
  display_name_en,
  display_name_he,
  description_en,
  description_he,
  default_value,
  category,
  requires_approval
) VALUES
  (
    'backup_local_enabled',
    'Local Backup',
    'גיבוי מקומי',
    'Allow organization to create encrypted local backups',
    'אפשר לארגון ליצור גיבויים מוצפנים מקומיים',
    'false'::jsonb,
    'backup',
    true
  ),
  (
    'backup_oauth_enabled',
    'Cloud Backup (OAuth)',
    'גיבוי ענן (Google Drive, OneDrive)',
    'Allow organization to backup to cloud storage providers',
    'אפשר לארגון לגבות לספקי אחסון ענן',
    'false'::jsonb,
    'backup',
    true
  ),
  (
    'can_export_pdf_reports',
    'Export PDF Reports',
    'ייצוא דוחות PDF',
    'Allow organization to export student session records to professional PDF documents',
    'אפשר לארגון לייצא רישומי מפגשים של תלמידים למסמכי PDF מקצועיים',
    'false'::jsonb,
    'features',
    true
  ),
  (
    'can_use_custom_logo_on_exports',
    'Custom Logo on Exports',
    'לוגו מותאם ביצוא',
    'Allow organization to print its custom logo on PDF exports',
    'אפשר לארגון להדפיס את הלוגו המותאם שלו בייצוא PDF',
    'false'::jsonb,
    'branding',
    true
  ),
  (
    'logo_enabled',
    'Custom Logo',
    'לוגו מותאם אישית',
    'Allow organization to upload and use a custom logo',
    'אפשר לארגון להעלות ולהשתמש בלוגו מותאם אישית',
    'false'::jsonb,
    'branding',
    true
  ),
  (
    'session_form_preanswers_cap',
    'Session Form: Preanswers Cap',
    'טופס מפגש: תקרת תשובות מוכנות',
    'Maximum number of preconfigured answers allowed per question (text/textarea)',
    'מספר מרבי של תשובות מוכנות לשאלה (טקסט/טקסט חופשי)',
    '50'::jsonb,
    'features',
    false
  ),
  (
    'session_form_preanswers_enabled',
    'Session Form: Preconfigured Answers',
    'טופס מפגש: תשובות מוכנות מראש',
    'Allow organizations to configure predefined answer lists for text/textarea questions',
    'אפשר לארגון להגדיר רשימות תשובות מוכנות לשאלות טקסט/טקסט חופשי',
    'true'::jsonb,
    'features',
    false
  ),
  (
    'session_reports_enabled',
    'Session Reports',
    'דיווחי מפגשים',
    'Allow organization instructors to document lesson sessions via session reports',
    'אפשר למדריכי הארגון לתעד מפגשי שיעורים באמצעות דיווחי מפגשים',
    'false'::jsonb,
    'features',
    true
  ),
  (
    'storage_access_level',
    'Storage Configuration Access',
    'גישה להגדרות אחסון',
    'Determines if the organization can configure storage and which modes are available. Options: false (locked), "byos_only" (BYOS only), "managed_only" (Managed only), "all" (both modes).',
    'קובע האם הארגון יכול להגדיר אחסון ואילו מצבים זמינים. אפשרויות: false (נעול), "byos_only" (BYOS בלבד), "managed_only" (מנוהל בלבד), "all" (שני המצבים).',
    'false'::jsonb,
    'storage',
    true
  ),
  (
    'storage_grace_period_days',
    'Storage Grace Period (Days)',
    'תקופת חסד לאחסון (ימים)',
    'Number of days users have to download files after storage is disconnected before permanent deletion',
    'מספר הימים שיש למשתמשים להוריד קבצים לאחר ניתוק האחסון לפני מחיקה סופית',
    '30'::jsonb,
    'storage',
    false
  )
ON CONFLICT (permission_key) DO UPDATE SET
  display_name_en = COALESCE(NULLIF(public.permission_registry.display_name_en, ''), EXCLUDED.display_name_en),
  display_name_he = COALESCE(NULLIF(public.permission_registry.display_name_he, ''), EXCLUDED.display_name_he),
  description_en = COALESCE(public.permission_registry.description_en, EXCLUDED.description_en),
  description_he = COALESCE(public.permission_registry.description_he, EXCLUDED.description_he),
  default_value = COALESCE(public.permission_registry.default_value, EXCLUDED.default_value),
  category = COALESCE(NULLIF(public.permission_registry.category, ''), EXCLUDED.category),
  requires_approval = COALESCE(public.permission_registry.requires_approval, EXCLUDED.requires_approval),
  updated_at = NOW();

-- =================================================================
-- Permission helpers
-- =================================================================

-- get_default_permissions()
-- Aggregates all permission_key → default_value pairs from permission_registry.
CREATE OR REPLACE FUNCTION public.get_default_permissions()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  result JSONB;
BEGIN
  SELECT jsonb_object_agg(permission_key, default_value)
  INTO result
  FROM public.permission_registry;

  RETURN COALESCE(result, '{}'::jsonb);
END;
$$;

-- initialize_org_permissions(p_org_id)
-- Ensures the organizations.permissions JSONB column is populated.
-- If empty/null → sets to registry defaults.
-- Otherwise → merges any newly-added registry keys into existing permissions.
CREATE OR REPLACE FUNCTION public.initialize_org_permissions(p_org_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
DECLARE
  current_permissions JSONB;
  default_permissions JSONB;
  merged_permissions JSONB;
  permission_key TEXT;
  default_value JSONB;
BEGIN
  SELECT permissions
  INTO current_permissions
  FROM public.organizations
  WHERE id = p_org_id;

  default_permissions := public.get_default_permissions();

  IF current_permissions IS NULL OR
     current_permissions = '{}'::jsonb OR
     jsonb_typeof(current_permissions) = 'null' OR
     (SELECT COUNT(*) FROM jsonb_object_keys(current_permissions)) = 0 THEN

    UPDATE public.organizations
    SET permissions = default_permissions,
        updated_at = NOW()
    WHERE id = p_org_id;

    RETURN default_permissions;
  END IF;

  merged_permissions := current_permissions;

  FOR permission_key, default_value IN
    SELECT key, value
    FROM jsonb_each(default_permissions)
  LOOP
    IF NOT (merged_permissions ? permission_key) THEN
      merged_permissions := jsonb_set(
        merged_permissions,
        ARRAY[permission_key],
        default_value,
        true
      );
    END IF;
  END LOOP;

  UPDATE public.organizations
  SET permissions = merged_permissions,
      updated_at = NOW()
  WHERE id = p_org_id;

  RETURN merged_permissions;
END;
$$;

-- =================================================================
-- Schema introspection
-- =================================================================
-- schema_introspection_v1() returns the public schema as JSON for the org purge drift check
-- (api/org-purge/drift-check.js). Only service_role may execute it. The patch-engine functions that
-- once sat here (schema_run_selects_v1, schema_execute_statements_v1) are removed by migration
-- 0006_function_execute_privileges.

CREATE OR REPLACE FUNCTION public.schema_introspection_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result jsonb;
BEGIN
  result := jsonb_build_object(
    'generated_at', NOW(),
    'schema', 'public',
    'tables', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'name', c.relname,
          'columns', (
            SELECT COALESCE(jsonb_agg(
              jsonb_build_object(
                'name', a.attname,
                'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
                'nullable', NOT a.attnotnull,
                'default', pg_get_expr(ad.adbin, ad.adrelid)
              ) ORDER BY a.attnum
            ), '[]'::jsonb)
            FROM pg_attribute a
            LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
            WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          ),
          'primary_key', (
            SELECT COALESCE(jsonb_agg(att.attname ORDER BY ord.ordinality), '[]'::jsonb)
            FROM pg_index i
            JOIN unnest(i.indkey) WITH ORDINALITY AS ord(attnum, ordinality) ON TRUE
            JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum = ord.attnum
            WHERE i.indrelid = c.oid AND i.indisprimary
          )
        )
      ), '[]'::jsonb)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
    ),
    'indexes', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'table', tablename,
          'name', indexname,
          'definition', indexdef
        )
      ), '[]'::jsonb)
      FROM pg_indexes
      WHERE schemaname = 'public'
    ),
    'constraints', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'table', cls.relname,
          'name', con.conname,
          'type', con.contype,
          'definition', pg_get_constraintdef(con.oid)
        )
      ), '[]'::jsonb)
      FROM pg_constraint con
      JOIN pg_class cls ON cls.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = cls.relnamespace
      WHERE n.nspname = 'public'
    ),
    'rls', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'table', c.relname,
          'enabled', c.relrowsecurity
        )
      ), '[]'::jsonb)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
    ),
    'policies', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'table', p.tablename,
          'name', p.policyname,
          'command', p.cmd,
          'roles', p.roles,
          'using', p.qual,
          'check', p.with_check
        )
      ), '[]'::jsonb)
      FROM pg_policies p
      WHERE p.schemaname = 'public'
    ),
    'views', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'name', c.relname,
          'definition', pg_get_viewdef(c.oid, true)
        )
      ), '[]'::jsonb)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'v'
    ),
    'extensions', (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'name', extname,
          'schema', n.nspname,
          'version', extversion
        )
      ), '[]'::jsonb)
      FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
    )
  );

  RETURN result;
END;
$$;

-- Execute privileges: the "Function execute privileges" section at the end of this script.

-- -----------------------------------------------------------------
-- Ledger accounts: one per client, student or fund; ledger_transactions holds money events only
-- (payments, refunds, voids, manual adjustments and payments received from a fund).
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.ledger_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id),
  account_type text NOT NULL DEFAULT 'client_profile',
  client_profile_id uuid NULL REFERENCES public.client_profiles(id) ON DELETE CASCADE,
  student_id uuid NULL REFERENCES public.students(id) ON DELETE SET NULL,
  hmo_provider_id uuid NULL REFERENCES public.hmo_providers(id) ON DELETE RESTRICT,
  service_id uuid NULL REFERENCES public."Services"(id) ON DELETE SET NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT ledger_accounts_account_type_check CHECK (account_type IN ('student', 'client_profile', 'hmo_provider')),
  CONSTRAINT ledger_accounts_target_check CHECK (
    (account_type = 'student' AND student_id IS NOT NULL AND hmo_provider_id IS NULL)
    OR (account_type = 'client_profile' AND client_profile_id IS NOT NULL AND student_id IS NULL AND hmo_provider_id IS NULL)
    OR (account_type = 'hmo_provider' AND hmo_provider_id IS NOT NULL AND student_id IS NULL AND client_profile_id IS NULL)
  )
);

ALTER TABLE public.ledger_accounts
  ADD COLUMN IF NOT EXISTS account_type text NULL,
  ADD COLUMN IF NOT EXISTS hmo_provider_id uuid NULL REFERENCES public.hmo_providers(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

ALTER TABLE public.ledger_accounts
  ALTER COLUMN client_profile_id DROP NOT NULL,
  ALTER COLUMN account_type DROP DEFAULT,
  ALTER COLUMN account_type DROP NOT NULL,
  ALTER COLUMN is_active SET DEFAULT true;

UPDATE public.ledger_accounts
SET hmo_provider_id = NULL
WHERE hmo_provider_id IS NOT NULL
  AND student_id IS NOT NULL;

UPDATE public.ledger_accounts
SET account_type = CASE
  WHEN hmo_provider_id IS NOT NULL THEN 'hmo_provider'
  WHEN student_id IS NOT NULL THEN 'student'
  WHEN client_profile_id IS NOT NULL THEN 'client_profile'
  ELSE account_type
END
WHERE account_type IS NULL OR account_type NOT IN ('student', 'client_profile', 'hmo_provider');

UPDATE public.ledger_accounts account
SET client_profile_id = student.client_profile_id
FROM public.students student
WHERE account.org_id = student.org_id
  AND account.student_id = student.id
  AND account.account_type = 'student'
  AND account.client_profile_id IS NULL
  AND student.client_profile_id IS NOT NULL;

INSERT INTO public.ledger_accounts (
  org_id,
  account_type,
  client_profile_id,
  student_id,
  hmo_provider_id,
  service_id,
  is_active,
  metadata
)
SELECT
  provider.org_id,
  'hmo_provider',
  NULL,
  NULL,
  provider.id,
  NULL,
  COALESCE(provider.is_active, true),
  jsonb_build_object('created_by', 'hmo_provider_account_backfill')
FROM public.hmo_providers provider
WHERE NOT EXISTS (
  SELECT 1
  FROM public.ledger_accounts account
  WHERE account.org_id = provider.org_id
    AND account.account_type = 'hmo_provider'
    AND account.hmo_provider_id = provider.id
);

UPDATE public.ledger_transactions tx
SET ledger_account_id = account.id
FROM public.ledger_accounts account
WHERE tx.org_id = account.org_id
  AND tx.hmo_provider_id = account.hmo_provider_id
  AND account.account_type = 'hmo_provider'
  AND tx.hmo_provider_id IS NOT NULL
  AND tx.ledger_account_id IS NULL;

DO $$
DECLARE
  v_invalid_count integer := 0;
BEGIN
  SELECT COUNT(*)
    INTO v_invalid_count
  FROM public.ledger_accounts account
  WHERE NOT (
    (account.account_type = 'student' AND account.student_id IS NOT NULL AND account.hmo_provider_id IS NULL)
    OR (account.account_type = 'client_profile' AND account.client_profile_id IS NOT NULL AND account.student_id IS NULL AND account.hmo_provider_id IS NULL)
    OR (account.account_type = 'hmo_provider' AND account.hmo_provider_id IS NOT NULL AND account.student_id IS NULL AND account.client_profile_id IS NULL)
  );

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'ledger_accounts migration blocked: % invalid rows remain; inspect public.ledger_accounts before applying strict constraints', v_invalid_count;
  END IF;
END $$;

ALTER TABLE public.ledger_accounts
  ALTER COLUMN account_type SET NOT NULL,
  ALTER COLUMN account_type SET DEFAULT 'client_profile';

DO $$
BEGIN
  ALTER TABLE public.ledger_accounts
    DROP CONSTRAINT IF EXISTS ledger_accounts_account_type_check;
  ALTER TABLE public.ledger_accounts
    DROP CONSTRAINT IF EXISTS ledger_accounts_target_check;
EXCEPTION
  WHEN undefined_object THEN NULL;
END $$;

ALTER TABLE public.ledger_accounts
  ADD CONSTRAINT ledger_accounts_account_type_check
  CHECK (account_type IN ('student', 'client_profile', 'hmo_provider'));

ALTER TABLE public.ledger_accounts
  ADD CONSTRAINT ledger_accounts_target_check
  CHECK (
    (account_type = 'student' AND student_id IS NOT NULL AND hmo_provider_id IS NULL)
    OR (account_type = 'client_profile' AND client_profile_id IS NOT NULL AND student_id IS NULL AND hmo_provider_id IS NULL)
    OR (account_type = 'hmo_provider' AND hmo_provider_id IS NOT NULL AND student_id IS NULL AND client_profile_id IS NULL)
  );

CREATE INDEX IF NOT EXISTS ledger_accounts_client_profile_idx
  ON public.ledger_accounts (org_id, client_profile_id);

CREATE INDEX IF NOT EXISTS ledger_accounts_student_idx
  ON public.ledger_accounts (org_id, student_id)
  WHERE student_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_student_uidx
  ON public.ledger_accounts (org_id, student_id)
  WHERE account_type = 'student' AND student_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_client_profile_uidx
  ON public.ledger_accounts (org_id, client_profile_id)
  WHERE account_type = 'client_profile' AND client_profile_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_hmo_provider_uidx
  ON public.ledger_accounts (org_id, hmo_provider_id)
  WHERE account_type = 'hmo_provider' AND hmo_provider_id IS NOT NULL;



-- RLS for billing ledger tables
ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_transactions ENABLE ROW LEVEL SECURITY;

-- =================================================================
-- Patch 2026-05-04: Privacy / pseudonymization status columns
-- =================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'students'
      AND column_name  = 'privacy_status'
  ) THEN
    ALTER TABLE public.students
      ADD COLUMN IF NOT EXISTS privacy_status text NOT NULL DEFAULT 'active'
        CHECK (privacy_status IN ('active', 'anonymized'));
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'client_profiles'
      AND column_name  = 'privacy_status'
  ) THEN
    ALTER TABLE public.client_profiles
      ADD COLUMN IF NOT EXISTS privacy_status text NOT NULL DEFAULT 'active'
        CHECK (privacy_status IN ('active', 'anonymized'));
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS students_privacy_status_idx
  ON public.students (org_id, privacy_status);

CREATE INDEX IF NOT EXISTS client_profiles_privacy_status_idx
  ON public.client_profiles (org_id, privacy_status);

-- =================================================================
-- Patch 2026-05-04b: Encrypted Bucket — pii_encrypted_data columns
-- =================================================================
-- Strategy: Collect all sensitive fields into a single JSON object,
-- AES-256-GCM-encrypt the serialized string, and store the ciphertext in
-- pii_encrypted_data (text). On anonymize the source columns are NULLed.
-- Existing column types are NEVER changed.
--
-- Bucket contents:
--   students         : notes_internal, medical_provider, metadata
--   client_profiles  : identity_number, phone, email, date_of_birth, safety_note, metadata
--   guardians        : phone, email, metadata
--
-- Names (first_name, middle_name, last_name) are intentionally excluded
-- from the bucket on all tables to preserve searchability.
--
-- privacy_status is added to students and client_profiles (tracked ownership).
-- Guardians do not carry privacy_status — their anonymization is a side-effect
-- of the linked student and is controlled by the endpoint's sole-link check.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'students'
      AND column_name = 'pii_encrypted_data'
  ) THEN
    ALTER TABLE public.students ADD COLUMN IF NOT EXISTS pii_encrypted_data text NULL;
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'client_profiles'
      AND column_name = 'pii_encrypted_data'
  ) THEN
    ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS pii_encrypted_data text NULL;
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'guardians'
      AND column_name = 'pii_encrypted_data'
  ) THEN
    ALTER TABLE public.guardians ADD COLUMN IF NOT EXISTS pii_encrypted_data text NULL;
  END IF;
EXCEPTION
  WHEN others THEN NULL;
END $$;

-- -----------------------------------------------------------------
-- Legal hold and sealing (api/_shared/pii-sealing.js)
-- -----------------------------------------------------------------
-- legal_hold_at: set while the client's records are needed for a dispute or a legal demand. It
-- blocks sealing (seal_client_pii) and the org purge (drift check C8). Who placed it and why is in
-- audit_log (client.legal_hold_placed).
ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS legal_hold_at timestamptz NULL;

-- minor_records_until: the last day of the year in which a sealed client turns 26. Sealing empties the
-- birth date, and client_delete_after needs it.
ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS minor_records_until date NULL;

-- sealed_client_records: the encrypted copy of a record of a sealed client whose readable columns were
-- emptied (seal_client_record). One row for each record each time it is sealed.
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

-- The columns sealed in each table of a client's records, and what is left in them. The same list is
-- SEALED_RECORDS in api/_shared/pii-sealing.js (a test compares them). NULL for any other table.
CREATE OR REPLACE FUNCTION public.sealed_record_blank(p_table text)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT '{
    "form_submissions": {"answers": {}, "alert_flags": null, "metadata": null, "otp_metadata": {}},
    "Documents": {"name": "מסמך אטום", "original_name": "מסמך אטום", "metadata": null},
    "waiting_list_entries": {"notes": null, "priority_reason": null, "metadata": null},
    "hmo_authorizations": {"notes": null, "workflow_notes_override": null},
    "lesson_templates": {"notes_internal": null},
    "history_log": {"old_values": null, "new_values": null},
    "import_candidates": {"candidate_data": {}},
    "import_rows": {"raw_data": {}},
    "email_log": {"to_email": "", "subject": null, "metadata": {}}
  }'::jsonb -> p_table;
$$;

-- Seals one record inside the transaction of seal_client_pii: keeps the ciphertext and empties the
-- columns. The record must be the client's, and its values the ones the API encrypted. An email has no
-- link to a client: the API finds it by the address it is about to seal.
CREATE OR REPLACE FUNCTION public.seal_client_record(p_org_id uuid, p_client_profile_id uuid, p_row jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_table text := p_row ->> 'table';
  v_id uuid := (p_row ->> 'id')::uuid;
  v_blank jsonb := public.sealed_record_blank(p_row ->> 'table');
  v_owner text;
  v_columns text;
  v_current jsonb;
BEGIN
  IF v_blank IS NULL THEN
    RAISE EXCEPTION 'seal_table_unknown';
  END IF;
  v_owner := CASE v_table
    WHEN 'form_submissions' THEN 't.client_profile_id = $3'
    WHEN 'waiting_list_entries' THEN 't.client_profile_id = $3'
    WHEN 'Documents' THEN 't.entity_id = ANY (public.client_document_owners($1, $3))'
    WHEN 'hmo_authorizations' THEN 't.student_id IN (SELECT s.id FROM public.students AS s WHERE s.org_id = $1 AND s.client_profile_id = $3)'
    WHEN 'lesson_templates' THEN 't.student_id IN (SELECT s.id FROM public.students AS s WHERE s.org_id = $1 AND s.client_profile_id = $3)'
    WHEN 'history_log' THEN 't.entity_table = ''form_submissions'' AND $3 = ANY (t.related_ids)'
    WHEN 'import_candidates' THEN 't.id = ANY (public.client_import_candidates($1, $3))'
    WHEN 'import_rows' THEN 'EXISTS (SELECT 1 FROM public.import_candidates AS c WHERE c.org_id = $1
      AND c.id = ANY (public.client_import_candidates($1, $3)) AND (c.source_row_id = t.id OR t.id = ANY (c.merged_from_row_ids)))'
    WHEN 'email_log' THEN '$3 IS NOT NULL'
  END;

  EXECUTE format('SELECT to_jsonb(t) FROM public.%I AS t WHERE t.org_id = $1 AND t.id = $2 AND %s FOR UPDATE', v_table, v_owner)
    INTO v_current USING p_org_id, v_id, p_client_profile_id;
  SELECT jsonb_object_agg(key, v_current -> key), string_agg(quote_ident(key), ', ' ORDER BY key)
    INTO v_current, v_columns
    FROM jsonb_object_keys(v_blank) AS key
    WHERE v_current IS NOT NULL;
  IF v_current IS NULL OR v_current IS DISTINCT FROM (p_row -> 'expected') THEN
    RAISE EXCEPTION 'seal_conflict';
  END IF;

  INSERT INTO public.sealed_client_records (org_id, client_profile_id, source_table, source_id, sealed)
  VALUES (p_org_id, p_client_profile_id, v_table, v_id, p_row ->> 'sealed');

  IF v_table = 'history_log' THEN
    PERFORM set_config('reinex.log_maintenance', 'on', true);
  END IF;
  EXECUTE format(
    'UPDATE public.%1$I AS t SET (%2$s) = (SELECT %2$s FROM jsonb_populate_record(t, $3)) WHERE t.org_id = $1 AND t.id = $2',
    v_table, v_columns
  ) USING p_org_id, v_id, v_blank;
  PERFORM set_config('reinex.log_maintenance', 'off', true);
END;
$$;

-- The import candidates that became this client, a student of theirs or a guardian of theirs.
CREATE OR REPLACE FUNCTION public.client_import_candidates(p_org_id uuid, p_client_profile_id uuid)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  RETURN ARRAY(
    SELECT DISTINCT l.candidate_id FROM public.import_commit_ledger AS l
    WHERE l.org_id = p_org_id AND l.live_resource_id = ANY (public.client_document_owners(p_org_id, p_client_profile_id))
  );
END;
$$;

-- seal_client_pii: writes the ciphertexts of one client in one transaction: all rows or none.
-- p_rows is an array of {"table", "id", "expected", "sealed"}: "expected" holds the values the API
-- encrypted and "sealed" the ciphertext. A row whose values are no longer the expected ones stops
-- the whole call (seal_conflict), so a value changed meanwhile is never erased without a copy, and
-- neither is a column the API did not encrypt. A guardian with another client that is not sealed is
-- refused as well. Rows of the client's other records go to seal_client_record.
CREATE OR REPLACE FUNCTION public.seal_client_pii(
  p_org_id uuid,
  p_student_id uuid,
  p_client_profile_id uuid,
  p_rows jsonb
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_hold timestamptz;
  v_row jsonb;
  v_id uuid;
  v_sealed text;
  v_current jsonb;
  v_count integer := 0;
BEGIN
  SELECT legal_hold_at INTO v_hold
  FROM public.client_profiles
  WHERE org_id = p_org_id AND id = p_client_profile_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_not_found';
  END IF;
  IF v_hold IS NOT NULL THEN
    RAISE EXCEPTION 'legal_hold_active';
  END IF;
  PERFORM set_config('reinex.actor', 'system:client_sealing', true);

  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    v_id := (v_row ->> 'id')::uuid;
    v_sealed := v_row ->> 'sealed';
    v_current := NULL;
    IF COALESCE(v_sealed, '') = '' THEN
      RAISE EXCEPTION 'seal_value_missing';
    END IF;

    IF v_row ->> 'table' = 'students' THEN
      SELECT jsonb_build_object(
        'notes_internal', notes_internal, 'medical_provider', medical_provider, 'medical_flags', medical_flags,
        'metadata', metadata, 'pii_encrypted_data', pii_encrypted_data
      ) INTO v_current
      FROM public.students
      WHERE org_id = p_org_id AND id = v_id AND id = p_student_id AND client_profile_id = p_client_profile_id
      FOR UPDATE;
      IF v_current IS DISTINCT FROM (v_row -> 'expected') THEN
        RAISE EXCEPTION 'seal_conflict';
      END IF;
      UPDATE public.students
      SET pii_encrypted_data = v_sealed, privacy_status = 'anonymized',
        notes_internal = NULL, medical_provider = NULL, medical_flags = NULL, metadata = NULL
      WHERE org_id = p_org_id AND id = v_id;

    ELSIF v_row ->> 'table' = 'client_profiles' THEN
      SELECT jsonb_build_object(
        'identity_number', identity_number, 'phone', phone, 'email', email,
        'date_of_birth', date_of_birth, 'safety_note', safety_note, 'metadata', metadata, 'pii_encrypted_data', pii_encrypted_data
      ) INTO v_current
      FROM public.client_profiles
      WHERE org_id = p_org_id AND id = v_id AND id = p_client_profile_id
      FOR UPDATE;
      IF v_current IS DISTINCT FROM (v_row -> 'expected') THEN
        RAISE EXCEPTION 'seal_conflict';
      END IF;
      UPDATE public.client_profiles
      SET pii_encrypted_data = v_sealed, privacy_status = 'anonymized',
        minor_records_until = COALESCE(make_date(EXTRACT(YEAR FROM date_of_birth)::integer + 26, 12, 31), minor_records_until),
        identity_number = NULL, phone = NULL, email = NULL, date_of_birth = NULL,
        safety_note = NULL, metadata = NULL
      WHERE org_id = p_org_id AND id = v_id;

    ELSIF v_row ->> 'table' = 'guardians' THEN
      SELECT jsonb_build_object(
        'phone', g.phone, 'email', g.email, 'metadata', g.metadata, 'pii_encrypted_data', g.pii_encrypted_data
      ) INTO v_current
      FROM public.guardians AS g
      WHERE g.org_id = p_org_id AND g.id = v_id
        AND EXISTS (
          SELECT 1 FROM public.client_guardians AS link
          WHERE link.org_id = p_org_id AND link.guardian_id = g.id AND link.client_profile_id = p_client_profile_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.client_guardians AS link
          JOIN public.client_profiles AS other ON other.id = link.client_profile_id
          WHERE link.org_id = p_org_id AND link.guardian_id = g.id
            AND link.client_profile_id <> p_client_profile_id
            AND other.privacy_status <> 'anonymized'
        )
      FOR UPDATE OF g;
      IF v_current IS DISTINCT FROM (v_row -> 'expected') THEN
        RAISE EXCEPTION 'seal_conflict';
      END IF;
      UPDATE public.guardians
      SET pii_encrypted_data = v_sealed, phone = NULL, email = NULL, metadata = NULL
      WHERE org_id = p_org_id AND id = v_id;

    ELSE
      PERFORM public.seal_client_record(p_org_id, p_client_profile_id, v_row);
    END IF;
    v_count := v_count + 1;
  END LOOP;

  -- Emptying a session report wrote its answers to history_log. The entry stays, without the values.
  PERFORM set_config('reinex.log_maintenance', 'on', true);
  UPDATE public.history_log SET old_values = NULL, new_values = NULL
  WHERE org_id = p_org_id AND entity_table = 'form_submissions' AND p_client_profile_id = ANY (related_ids) AND changed_at = now();
  PERFORM set_config('reinex.log_maintenance', 'off', true);
  RETURN v_count;
END;
$$;

-- -----------------------------------------------------------------
-- public.contact_requests
-- Landing page access-request form submissions.
-- Written by service_role only (public endpoint, no auth).
-- No org_id — these are pre-org inquiries from prospective customers.
-- -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.contact_requests (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL,
  org_name   text        NOT NULL,
  email      text        NOT NULL,
  phone      text,
  message    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS contact_requests_email_created_idx
  ON public.contact_requests (email, created_at DESC);

ALTER TABLE public.contact_requests ENABLE ROW LEVEL SECURITY;

-- Service role only, like every table.

-- =================================================================
-- Import Workspace: Four-Table Phase 1 Staging Foundation
-- =================================================================
-- Tables: import_workspaces, import_rows, import_candidates, import_commit_ledger
-- All staging data is tenant-scoped via org_id.
-- ON DELETE CASCADE on workspace_id ensures workspace deletion cleans
-- up all staged rows, candidates, and ledger entries atomically.
-- =================================================================

CREATE TABLE IF NOT EXISTS public.import_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_workspaces_status_check CHECK (
    status IN (
      'draft',
      'profiling',
      'mapping',
      'analyzing',
      'needs_review',
      'ready_to_commit',
      'partially_committed',
      'committed',
      'archived',
      'cancelled'
    )
  )
);

CREATE INDEX IF NOT EXISTS import_workspaces_org_status_idx
  ON public.import_workspaces (org_id, status);

CREATE INDEX IF NOT EXISTS import_workspaces_updated_idx
  ON public.import_workspaces (org_id, updated_at DESC);

-- import_rows: frontend-parsed row chunks.
-- raw_data is the permanent audit source of truth after R2 raw files expire (30-day TTL).
-- source_reference must include a timestamp/hash suffix so re-uploading a corrected
-- file never collides with the (workspace_id, source_reference, row_index) unique key.
CREATE TABLE IF NOT EXISTS public.import_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.import_workspaces(id) ON DELETE CASCADE,
  source_reference text NOT NULL CHECK (source_reference <> ''),
  row_index integer NOT NULL,
  raw_data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_rows_row_index_non_neg CHECK (row_index >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS import_rows_workspace_source_row_idx
  ON public.import_rows (workspace_id, source_reference, row_index);

CREATE INDEX IF NOT EXISTS import_rows_org_workspace_idx
  ON public.import_rows (org_id, workspace_id);

CREATE INDEX IF NOT EXISTS import_rows_workspace_source_idx
  ON public.import_rows (workspace_id, source_reference);

-- import_candidates: normalized Golden Record entities ready for review, dry-run, and commit.
-- blocking_issues_count is denormalized from issues[] — backend must recalculate on every issues write.
-- depends_on_candidate_id is the Phase 1 single-parent DAG for guardian links and notes.
-- SET NULL on depends_on deletion ensures children become unblocked rather than orphaned.
CREATE TABLE IF NOT EXISTS public.import_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.import_workspaces(id) ON DELETE CASCADE,
  entity_type text NOT NULL,
  status text NOT NULL DEFAULT 'needs_review',
  candidate_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  merged_from_row_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  blocking_issues_count integer NOT NULL DEFAULT 0,
  decisions jsonb NOT NULL DEFAULT '{}'::jsonb,
  depends_on_candidate_id uuid REFERENCES public.import_candidates(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_candidates_entity_type_check CHECK (
    entity_type IN (
      'customer',
      'guardian',
      'guardian_link',
      'service',
      'instructor',
      'lesson',
      'lesson_participant',
      'student_note'
    )
  ),
  CONSTRAINT import_candidates_status_check CHECK (
    status IN (
      'needs_review',
      'ready',
      'blocked',
      'blocked_by_dependency',
      'skipped',
      'committed',
      'failed'
    )
  ),
  CONSTRAINT import_candidates_blocking_count_non_negative_check CHECK (blocking_issues_count >= 0),
  CONSTRAINT import_candidates_no_self_dependency_check CHECK (
    depends_on_candidate_id IS NULL OR depends_on_candidate_id <> id
  )
);

CREATE INDEX IF NOT EXISTS import_candidates_workspace_status_idx
  ON public.import_candidates (workspace_id, status);

CREATE INDEX IF NOT EXISTS import_candidates_workspace_entity_idx
  ON public.import_candidates (workspace_id, entity_type);

CREATE INDEX IF NOT EXISTS import_candidates_workspace_entity_status_idx
  ON public.import_candidates (workspace_id, entity_type, status);

CREATE INDEX IF NOT EXISTS import_candidates_org_workspace_idx
  ON public.import_candidates (org_id, workspace_id);

-- Sparse index: only rows with a parent dependency need this lookup
CREATE INDEX IF NOT EXISTS import_candidates_dependency_idx
  ON public.import_candidates (depends_on_candidate_id)
  WHERE depends_on_candidate_id IS NOT NULL;

-- The status of a workspace whose rows started to go live follows the rows: 'partially_committed' while
-- one is still open, 'committed' when all are imported or skipped. Before the first imported row the
-- steps of the import write the status themselves. Nothing else writes these two values.
CREATE OR REPLACE FUNCTION public.refresh_import_workspace_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.workspace_id) INTO v_ids FROM new_rows AS n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT o.workspace_id) INTO v_ids FROM old_rows AS o;
  ELSE
    SELECT array_agg(DISTINCT n.workspace_id) INTO v_ids
    FROM new_rows AS n JOIN old_rows AS o ON o.id = n.id
    WHERE o.status IS DISTINCT FROM n.status;
  END IF;
  IF v_ids IS NULL THEN
    RETURN NULL;
  END IF;

  -- Locked first, so two commits at once count one after the other.
  PERFORM 1 FROM public.import_workspaces AS w WHERE w.id = ANY (v_ids) ORDER BY w.id FOR UPDATE;

  UPDATE public.import_workspaces AS w
  SET status = CASE WHEN c.open_rows THEN 'partially_committed' ELSE 'committed' END, updated_at = now()
  FROM (
    SELECT ic.workspace_id, bool_or(ic.status NOT IN ('committed', 'skipped')) AS open_rows
    FROM public.import_candidates AS ic
    WHERE ic.workspace_id = ANY (v_ids)
    GROUP BY ic.workspace_id
    HAVING bool_or(ic.status = 'committed')
  ) AS c
  WHERE c.workspace_id = w.id AND w.status NOT IN ('archived', 'cancelled');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS import_candidates_workspace_status_insert ON public.import_candidates;
CREATE TRIGGER import_candidates_workspace_status_insert
  AFTER INSERT ON public.import_candidates
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.refresh_import_workspace_status();

DROP TRIGGER IF EXISTS import_candidates_workspace_status_update ON public.import_candidates;
CREATE TRIGGER import_candidates_workspace_status_update
  AFTER UPDATE ON public.import_candidates
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.refresh_import_workspace_status();

DROP TRIGGER IF EXISTS import_candidates_workspace_status_delete ON public.import_candidates;
CREATE TRIGGER import_candidates_workspace_status_delete
  AFTER DELETE ON public.import_candidates
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.refresh_import_workspace_status();

-- source_row_id: the anchor import_row this candidate was derived from.
-- Enables idempotent re-analysis upsert. Multiple rows merged into one candidate
-- are captured in merged_from_row_ids; source_row_id is the primary/first row.
ALTER TABLE public.import_candidates
  ADD COLUMN IF NOT EXISTS source_row_id uuid REFERENCES public.import_rows(id) ON DELETE CASCADE;

-- Stable import identity for candidates. Guardian links may need multiple
-- candidates from the same source row, so source_row_id alone is not enough.
ALTER TABLE public.import_candidates
  ADD COLUMN IF NOT EXISTS import_key text;

UPDATE public.import_candidates
   SET import_key = entity_type || ':' || source_row_id::text
 WHERE import_key IS NULL OR import_key = '';

ALTER TABLE public.import_candidates
  ALTER COLUMN import_key SET NOT NULL;

-- One source row may produce several entity candidates (customer, guardian,
-- guardian_link, service). Replace the legacy one-candidate-per-row key.
DROP INDEX IF EXISTS public.import_candidates_workspace_source_row_uidx;
DROP INDEX IF EXISTS public.import_candidates_workspace_source_row_entity_uidx;
CREATE INDEX IF NOT EXISTS import_candidates_workspace_source_row_entity_idx
  ON public.import_candidates (workspace_id, source_row_id, entity_type);

CREATE UNIQUE INDEX IF NOT EXISTS import_candidates_workspace_entity_key_uidx
  ON public.import_candidates (workspace_id, entity_type, import_key);

CREATE INDEX IF NOT EXISTS import_candidates_blocking_idx
  ON public.import_candidates (workspace_id, blocking_issues_count)
  WHERE blocking_issues_count > 0;

CREATE INDEX IF NOT EXISTS import_candidates_merged_rows_gin_idx
  ON public.import_candidates USING gin (merged_from_row_ids);

-- ── Migration: collapse legacy import entity types into the supported import set ──
-- The import pipeline supports customer, guardian, guardian_link, service,
-- instructor, lesson, and lesson_participant. student_note remains allowed only
-- for already-committed historical staging rows.
-- Legacy staging rows (active_student / inactive_student / student_note) and the old
-- guardian candidate_data shape are converted in-place so no backward-compat code is
-- needed. Every step is idempotent — each WHERE clause only matches un-migrated rows.

-- 1. active_student / inactive_student → customer (type 'student'), preserving the active flag.
UPDATE public.import_candidates
   SET entity_type    = 'customer',
       candidate_data = candidate_data
                          || jsonb_build_object('customer_type', 'student')
                          || jsonb_build_object('is_active', (entity_type = 'active_student')),
       updated_at     = now()
 WHERE entity_type IN ('active_student', 'inactive_student');

-- 2. Guardian candidate_data: the old analyzer flattened guardian columns into the
--    student-style keys. Rename them back to the canonical guardian_* keys so a single
--    source row can carry both a student and a guardian without colliding.
UPDATE public.import_candidates
   SET candidate_data = (candidate_data - 'first_name' - 'last_name' - 'phone' - 'email')
                          || jsonb_strip_nulls(jsonb_build_object(
                               'guardian_first_name', candidate_data -> 'first_name',
                               'guardian_last_name',  candidate_data -> 'last_name',
                               'guardian_phone',      candidate_data -> 'phone',
                               'guardian_email',      candidate_data -> 'email'
                             )),
       updated_at     = now()
 WHERE entity_type = 'guardian'
   AND (candidate_data ? 'first_name' OR candidate_data ? 'last_name'
        OR candidate_data ? 'phone' OR candidate_data ? 'email');

-- 3. student_note candidates: notes now live on the customer (candidate_data.note_text),
--    so standalone, un-committed legacy student_note rows are dropped. Committed rows are
--    left untouched as historical record.
DELETE FROM public.import_candidates
 WHERE entity_type = 'student_note'
   AND status <> 'committed';

-- 4. Drop the legacy entity_type CHECK constraint left under its ORIGINAL name.
--    The first version of this feature named it import_candidates_entity_type_chk;
--    a later commit renamed it to ..._entity_type_check in CREATE TABLE, but
--    CREATE TABLE IF NOT EXISTS never recreates an existing table, so databases
--    provisioned before the rename kept the _chk constraint — which predates the
--    'customer' type and was raising 23514 on customer inserts. Drop it by its
--    known name (no-op via IF EXISTS on fresh or already-fixed databases).
ALTER TABLE public.import_candidates
  DROP CONSTRAINT IF EXISTS import_candidates_entity_type_chk;

-- Ensure the canonical entity_type CHECK exists. Only adds it when no entity_type
-- CHECK remains (so we never stack a second one) AND the data already conforms (so
-- the ADD validates cleanly). Idempotent: a no-op once the canonical one is present.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.import_candidates'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%entity_type%'
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.import_candidates
     WHERE entity_type NOT IN (
       'customer', 'guardian', 'guardian_link', 'service',
       'instructor', 'lesson', 'lesson_participant', 'student_note'
     )
  ) THEN
    ALTER TABLE public.import_candidates
      ADD CONSTRAINT import_candidates_entity_type_check CHECK (
        entity_type IN (
          'customer', 'guardian', 'guardian_link', 'service',
          'instructor', 'lesson', 'lesson_participant', 'student_note'
        )
      );
  END IF;
END $$;

-- Expand environments that already have the former four-entity constraint.
ALTER TABLE public.import_candidates
  DROP CONSTRAINT IF EXISTS import_candidates_entity_type_check;

ALTER TABLE public.import_candidates
  ADD CONSTRAINT import_candidates_entity_type_check CHECK (
    entity_type IN (
      'customer', 'guardian', 'guardian_link', 'service',
      'instructor', 'lesson', 'lesson_participant', 'student_note'
    )
  );

-- import_commit_ledger: immutable audit trail for every live record created, updated, or linked
-- by an import commit. Workspace CASCADE handles bulk cleanup when a workspace is deleted.
CREATE TABLE IF NOT EXISTS public.import_commit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.import_workspaces(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES public.import_candidates(id) ON DELETE CASCADE,
  live_resource_type text NOT NULL CHECK (live_resource_type <> ''),
  live_resource_id uuid NOT NULL,
  action_taken text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_commit_ledger_action_check CHECK (action_taken IN ('create','update','link'))
);

CREATE INDEX IF NOT EXISTS import_commit_ledger_workspace_idx
  ON public.import_commit_ledger (workspace_id);

CREATE INDEX IF NOT EXISTS import_commit_ledger_candidate_idx
  ON public.import_commit_ledger (candidate_id);

CREATE INDEX IF NOT EXISTS import_commit_ledger_org_workspace_idx
  ON public.import_commit_ledger (org_id, workspace_id);

-- Supports provenance lookups: "was this live record imported?"
CREATE INDEX IF NOT EXISTS import_commit_ledger_resource_idx
  ON public.import_commit_ledger (org_id, live_resource_type, live_resource_id);

-- Enable RLS
ALTER TABLE public.import_workspaces    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_candidates    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_commit_ledger ENABLE ROW LEVEL SECURITY;

-- =================================================================
-- Import Workspace helper: recursive JSONB merge
-- =================================================================
-- Recursively merges JSON objects key-by-key. When either side is not an
-- object, the right-hand value replaces the left-hand value. Arrays replace
-- arrays rather than concatenating.
-- =================================================================
CREATE OR REPLACE FUNCTION public.jsonb_deep_merge(a jsonb, b jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN jsonb_typeof(a) = 'object' AND jsonb_typeof(b) = 'object' THEN
      coalesce((
        SELECT jsonb_object_agg(merged.key, merged.value)
        FROM (
          SELECT
            coalesce(left_side.key, right_side.key) AS key,
            CASE
              WHEN left_side.value IS NULL THEN right_side.value
              WHEN right_side.value IS NULL THEN left_side.value
              ELSE public.jsonb_deep_merge(left_side.value, right_side.value)
            END AS value
          FROM jsonb_each(a) AS left_side(key, value)
          FULL JOIN jsonb_each(b) AS right_side(key, value)
            ON left_side.key = right_side.key
        ) AS merged
      ), '{}'::jsonb)
    ELSE coalesce(b, a)
  END
$$;

-- =================================================================
-- Import Workspace RPC: atomic config deep-merge
-- =================================================================
-- Merges p_config_patch into the existing config column recursively so that:
--   - Nested keys present in p_config_patch overwrite the existing value.
--   - Nested keys absent from p_config_patch are left untouched.
-- This avoids the race condition where a blind Supabase JS .update({ config })
-- call overwrites keys written by a concurrent analysis or progress update.
--
-- Security: INVOKER, called by the API's service role only.
-- =================================================================
CREATE OR REPLACE FUNCTION public.patch_import_workspace_config(
  p_workspace_id uuid,
  p_org_id       uuid,
  p_config_patch jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_config jsonb;
BEGIN
  UPDATE public.import_workspaces
  SET
    config     = public.jsonb_deep_merge(config, p_config_patch),
    updated_at = now()
  WHERE id     = p_workspace_id
    AND org_id = p_org_id
  RETURNING config INTO v_config;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace_not_found' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_config;
END;
$$;

-- =================================================================
-- commit_import_chunk — REMOVED
-- The atomic PL/pgSQL commit RPC was replaced by the JS commit engine in
-- api/import-commit-chunk/. Drop the dead function so it is not left dangling.
-- =================================================================
DROP FUNCTION IF EXISTS public.commit_import_chunk(uuid, uuid, uuid[]);

-- =================================================================
-- Patch 2026-09-17: RateHistory is the single source of truth for pay rates
-- (docs/plans/payroll/payroll-prerequisites.md, P2).
-- A row means "from effective_date until the next row of the same kind, the rate is X".
-- pay_basis: lesson_hourly / lesson_flat (service required), attendance_hourly /
-- monthly_salary / leave_day (no service). Pay code reads only RateHistory.
-- =================================================================
ALTER TABLE public."RateHistory" ADD COLUMN IF NOT EXISTS "pay_basis" text NULL;
ALTER TABLE public."RateHistory" ADD COLUMN IF NOT EXISTS "created_at" timestamptz NOT NULL DEFAULT now();
ALTER TABLE public."RateHistory" ADD COLUMN IF NOT EXISTS "created_by" uuid NULL;

-- Legacy rows had no kind: a row with a service is a lesson rate, a row without one an hourly rate.
UPDATE public."RateHistory"
SET "pay_basis" = CASE WHEN "service_id" IS NOT NULL THEN 'lesson_hourly' ELSE 'attendance_hourly' END
WHERE "pay_basis" IS NULL;

ALTER TABLE public."RateHistory" ALTER COLUMN "pay_basis" SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'RateHistory_pay_basis_check'
      AND conrelid = 'public."RateHistory"'::regclass
  ) THEN
    ALTER TABLE public."RateHistory"
      ADD CONSTRAINT "RateHistory_pay_basis_check"
      CHECK ("pay_basis" IN ('lesson_hourly', 'lesson_flat', 'attendance_hourly', 'monthly_salary', 'leave_day'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'RateHistory_service_matches_pay_basis_check'
      AND conrelid = 'public."RateHistory"'::regclass
  ) THEN
    ALTER TABLE public."RateHistory"
      ADD CONSTRAINT "RateHistory_service_matches_pay_basis_check"
      CHECK (("pay_basis" IN ('lesson_hourly', 'lesson_flat')) = ("service_id" IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'RateHistory_rate_non_negative_check'
      AND conrelid = 'public."RateHistory"'::regclass
  ) THEN
    ALTER TABLE public."RateHistory"
      ADD CONSTRAINT "RateHistory_rate_non_negative_check"
      CHECK ("rate" >= 0);
  END IF;
END $$;

-- One rate per employee, kind, service and effective date ("no service" compares equal).
-- Created only when no duplicates exist, so an unexpected legacy duplicate can't abort the script.
DROP INDEX IF EXISTS public."RateHistory_employee_service_effective_date_key";

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public."RateHistory" rh
    GROUP BY rh."org_id", rh."employee_id", rh."pay_basis",
      COALESCE(rh."service_id", '00000000-0000-0000-0000-000000000000'::uuid), rh."effective_date"
    HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "RateHistory_employee_basis_service_effective_date_key"
      ON public."RateHistory" (
        "org_id", "employee_id", "pay_basis",
        COALESCE("service_id", '00000000-0000-0000-0000-000000000000'::uuid),
        "effective_date"
      );
  ELSE
    RAISE NOTICE 'setup-sql: RateHistory has duplicate rates for the same employee, kind, service and date; unique index not created.';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "RateHistory_employee_basis_effective_date_idx"
  ON public."RateHistory" ("org_id", "employee_id", "pay_basis", "effective_date");

-- =================================================================
-- A client's status today, and changing it (stage 7, S2)
-- =================================================================
-- "Active today" for SQL readers such as list_students_roster: the latest 'status' version in
-- client_settings_history on or before today's date in Israel ('Asia/Jerusalem', the zone of
-- every organisation today; api/_shared/local-time.js), active when there is none. It also shows
-- the next version after today, so a screen can say when a suspended client returns.
-- security_invoker: the caller's RLS applies to the tables it reads.
CREATE OR REPLACE VIEW public.client_status_today
WITH (security_invoker = true)
AS
SELECT
  cp.org_id,
  cp.id AS client_profile_id,
  COALESCE(current_version.settings_value #>> '{}', 'active') = 'active' AS is_active,
  current_version.effective_date AS status_since,
  next_version.settings_value #>> '{}' AS next_status,
  next_version.effective_date AS next_status_on
FROM public.client_profiles AS cp
LEFT JOIN LATERAL (
  SELECT h.settings_value, h.effective_date
  FROM public.client_settings_history AS h
  WHERE h.org_id = cp.org_id
    AND h.client_profile_id = cp.id
    AND h.setting_key = 'status'
    AND h.effective_date <= (now() AT TIME ZONE 'Asia/Jerusalem')::date
  ORDER BY h.effective_date DESC
  LIMIT 1
) AS current_version ON true
LEFT JOIN LATERAL (
  SELECT h.settings_value, h.effective_date
  FROM public.client_settings_history AS h
  WHERE h.org_id = cp.org_id
    AND h.client_profile_id = cp.id
    AND h.setting_key = 'status'
    AND h.effective_date > (now() AT TIME ZONE 'Asia/Jerusalem')::date
  ORDER BY h.effective_date ASC
  LIMIT 1
) AS next_version ON true;

-- The status on a date in a list of versions ([{ "d": date, "s": "active" | "inactive" }]); no
-- version on or before the date means active.
CREATE OR REPLACE FUNCTION public.client_status_in_versions(p_versions jsonb, p_date date)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT COALESCE((
    SELECT version.s
    FROM jsonb_to_recordset(COALESCE(p_versions, '[]'::jsonb)) AS version(d date, s text)
    WHERE version.d <= p_date
    ORDER BY version.d DESC
    LIMIT 1
  ), 'active');
$function$;

-- Changes a client's status from a date, in one transaction (api/_shared/client-status.js,
-- setClientProfileStatus; decision 11 of docs/plans/finance/student-billing-live.md).
--   'inactive' from p_effective_date, until p_return_date when given (an "active" version is
--     written on it): versions inside the range are replaced; the client's participants in lessons
--     whose local date is in the range are removed when they are unmarked ('scheduled') and have no
--     form submission and no line sent to a fund (insurance_submissions, also a cancelled one); a
--     lesson left with no participants is deleted. An unmarked participant with one of these stays
--     and is returned in kept_documented_participant_ids. From today, a lesson that already started also
--     stays, and is returned in kept_started_participant_ids: the client may be in it, and only a mark says
--     whether it is paid. From an earlier date it goes like the others. The templates are not changed:
--     generation skips a client who is not active on the date.
--   'active' from p_effective_date: later versions are removed.
-- A return: on every date this change turned from inactive to active (after 'active', or after a
-- suspension whose return date moved earlier) the client goes back into the existing scheduled
-- lessons of their active templates. A lesson that is full, or that overlaps another lesson of the
-- client, is not joined and is returned in conflicts. A lesson that was deleted is not created
-- again: a date from today on, in a week that already has generated lessons, where the template has
-- no lesson, is returned in missing_template_dates, with whether the slot is taken. Both lists let
-- the office find another time.
-- A return also takes back a leaving (leave_client_from_date) that has not started before the date: the
-- places in the templates and the waiting list entries it closed. A place that is gone, because the client
-- left earlier or its hour was given to somebody else, is returned in lost_places.
-- The profile's updated_at moves, so an edit form opened before the change is refused (update_student).
-- SECURITY INVOKER: called by the API's service_role after ensureMembership and the role check; it
-- takes p_org_id. Execute privileges: the "Function execute privileges" section at the end.
CREATE OR REPLACE FUNCTION public.set_client_profile_status(
  p_org_id uuid,
  p_client_profile_id uuid,
  p_status text,
  p_effective_date date,
  p_return_date date DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_until date := COALESCE(p_return_date, DATE '9999-12-31');
  v_today date := (now() AT TIME ZONE 'Asia/Jerusalem')::date;
  v_removed uuid[] := ARRAY[]::uuid[];
  v_kept uuid[] := ARRAY[]::uuid[];
  v_started uuid[] := ARRAY[]::uuid[];
  v_instances uuid[] := ARRAY[]::uuid[];
  v_deleted_lessons integer := 0;
  v_added integer := 0;
  v_before jsonb;
  v_after jsonb;
  v_back_from date;
  v_student_id uuid;
  v_templates uuid[];
  v_last_generated date;
  v_lesson record;
  v_reason text;
  v_overlapping uuid;
  v_count integer;
  v_max integer;
  v_conflicts jsonb := '[]'::jsonb;
  v_missing jsonb := '[]'::jsonb;
  v_lost jsonb := '[]'::jsonb;
  v_place record;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('active', 'inactive') THEN
    RAISE EXCEPTION 'invalid_status' USING ERRCODE = '22023';
  END IF;
  IF p_effective_date IS NULL THEN
    RAISE EXCEPTION 'invalid_effective_date' USING ERRCODE = '22023';
  END IF;
  IF p_return_date IS NOT NULL AND (p_status <> 'inactive' OR p_return_date <= p_effective_date) THEN
    RAISE EXCEPTION 'invalid_return_date' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.client_profiles
  WHERE id = p_client_profile_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_profile_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('d', h.effective_date, 's', h.settings_value #>> '{}')), '[]'::jsonb)
  INTO v_before
  FROM public.client_settings_history AS h
  WHERE h.org_id = p_org_id AND h.client_profile_id = p_client_profile_id AND h.setting_key = 'status';

  -- The versions ----------------------------------------------------------------------------
  -- A suspension replaces the versions inside it. A return ("active from a date") is from that
  -- date onward: later versions, such as a suspension scheduled ahead, are removed.
  IF p_status = 'inactive' THEN
    DELETE FROM public.client_settings_history
    WHERE org_id = p_org_id
      AND client_profile_id = p_client_profile_id
      AND setting_key = 'status'
      AND effective_date > p_effective_date
      AND effective_date < v_until;
  ELSE
    DELETE FROM public.client_settings_history
    WHERE org_id = p_org_id
      AND client_profile_id = p_client_profile_id
      AND setting_key = 'status'
      AND effective_date > p_effective_date;
  END IF;

  INSERT INTO public.client_settings_history
    (org_id, client_profile_id, setting_key, effective_date, settings_value, notes, created_by)
  VALUES
    (p_org_id, p_client_profile_id, 'status', p_effective_date, to_jsonb(p_status), p_notes, p_actor_user_id)
  ON CONFLICT (org_id, client_profile_id, setting_key, effective_date) DO UPDATE
    SET settings_value = EXCLUDED.settings_value,
        notes = EXCLUDED.notes,
        created_by = EXCLUDED.created_by,
        created_at = now();

  IF p_return_date IS NOT NULL THEN
    INSERT INTO public.client_settings_history
      (org_id, client_profile_id, setting_key, effective_date, settings_value, notes, created_by)
    VALUES
      (p_org_id, p_client_profile_id, 'status', p_return_date, to_jsonb('active'::text), p_notes, p_actor_user_id)
    ON CONFLICT (org_id, client_profile_id, setting_key, effective_date) DO UPDATE
      SET settings_value = EXCLUDED.settings_value,
          notes = EXCLUDED.notes,
          created_by = EXCLUDED.created_by,
          created_at = now();
  END IF;

  UPDATE public.client_profiles SET updated_at = clock_timestamp()
  WHERE id = p_client_profile_id AND org_id = p_org_id;

  -- A suspension: leave the unmarked, undocumented lessons in the range ---------------------
  IF p_status = 'inactive' THEN
    WITH in_range AS (
      SELECT lp.id, lp.lesson_instance_id, lp.participant_status,
        EXISTS (SELECT 1 FROM public.form_submissions fs WHERE fs.lesson_participant_id = lp.id)
          OR EXISTS (SELECT 1 FROM public.insurance_submissions AS sub WHERE sub.org_id = p_org_id AND sub.lesson_participant_id = lp.id)
          AS documented,
        p_effective_date >= v_today AND li.datetime_start <= now() AS started
      FROM public.lesson_participants AS lp
      JOIN public.lesson_instances AS li
        ON li.id = lp.lesson_instance_id
       AND li.org_id = p_org_id
      WHERE lp.org_id = p_org_id
        AND (
          lp.client_profile_id = p_client_profile_id
          OR lp.student_id IN (
            SELECT s.id FROM public.students AS s
            WHERE s.org_id = p_org_id AND s.client_profile_id = p_client_profile_id
          )
        )
        AND (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date >= p_effective_date
        AND (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date < v_until
    )
    SELECT
      COALESCE(array_agg(id) FILTER (WHERE participant_status = 'scheduled' AND NOT documented AND NOT started), ARRAY[]::uuid[]),
      COALESCE(array_agg(id) FILTER (WHERE participant_status = 'scheduled' AND documented), ARRAY[]::uuid[]),
      COALESCE(array_agg(id) FILTER (WHERE participant_status = 'scheduled' AND NOT documented AND started), ARRAY[]::uuid[]),
      COALESCE(array_agg(DISTINCT lesson_instance_id) FILTER (WHERE participant_status = 'scheduled' AND NOT documented AND NOT started), ARRAY[]::uuid[])
    INTO v_removed, v_kept, v_started, v_instances
    FROM in_range;

    DELETE FROM public.lesson_participants
    WHERE org_id = p_org_id AND id = ANY(v_removed);

    WITH emptied AS (
      DELETE FROM public.lesson_instances AS li
      WHERE li.org_id = p_org_id
        AND li.id = ANY(v_instances)
        AND NOT EXISTS (
          SELECT 1 FROM public.lesson_participants AS lp WHERE lp.lesson_instance_id = li.id
        )
      RETURNING li.id
    )
    SELECT count(*) INTO v_deleted_lessons FROM emptied;
  END IF;

  -- A return: the dates that became active --------------------------------------------------
  v_back_from := CASE WHEN p_status = 'active' THEN p_effective_date ELSE p_return_date END;
  SELECT s.id INTO v_student_id
  FROM public.students AS s
  WHERE s.org_id = p_org_id AND s.client_profile_id = p_client_profile_id
  LIMIT 1;

  -- A leaving that is taken back
  IF p_status = 'active' THEN
    FOR v_place IN
      SELECT ltp.id, lt.id AS template_id, lt.day_of_week, lt.time_of_day, lt.is_active,
        lt.valid_until AS template_until, ltp.valid_until, lt.metadata -> 'ended_by_leaving' AS ended,
        (SELECT svc.name FROM public."Services" AS svc WHERE svc.id = lt.service_id AND svc.org_id = p_org_id) AS service_name
      FROM public.lesson_template_participants AS ltp
      JOIN public.lesson_templates AS lt ON lt.id = ltp.template_id AND lt.org_id = p_org_id
      WHERE ltp.org_id = p_org_id
        AND ltp.student_id = v_student_id
        AND ltp.valid_until = (
          SELECT max(latest.valid_until) FROM public.lesson_template_participants AS latest
          WHERE latest.org_id = p_org_id AND latest.student_id = v_student_id
        )
      ORDER BY lt.id
      FOR UPDATE OF ltp, lt
    LOOP
      v_reason := 'left';
      IF v_place.valid_until >= p_effective_date - 1 AND (v_place.is_active OR v_place.ended IS NOT NULL) THEN
        BEGIN
          IF v_place.ended IS NOT NULL THEN
            UPDATE public.lesson_templates
            SET is_active = true,
                valid_until = (v_place.ended ->> 'valid_until')::date,
                metadata = NULLIF(metadata - 'ended_by_leaving', '{}'::jsonb)
            WHERE id = v_place.template_id AND org_id = p_org_id;
          END IF;
          UPDATE public.lesson_template_participants SET valid_until = NULL WHERE id = v_place.id AND org_id = p_org_id;
          UPDATE public.lesson_templates SET updated_at = clock_timestamp() WHERE id = v_place.template_id AND org_id = p_org_id;
          v_reason := NULL;
        EXCEPTION WHEN exclusion_violation THEN
          -- The hour was given to another template of the instructor.
          v_reason := 'taken';
        END;
      END IF;
      IF v_reason IS NOT NULL THEN
        v_lost := v_lost || jsonb_build_object(
          'template_id', v_place.template_id, 'reason', v_reason, 'day_of_week', v_place.day_of_week,
          'time', to_char(v_place.time_of_day, 'HH24:MI'), 'service_name', v_place.service_name
        );
      END IF;
    END LOOP;

    UPDATE public.waiting_list_entries
    SET status = metadata #>> '{closed_by_leaving,status}',
        accepts_one_off = (metadata #>> '{closed_by_leaving,accepts_one_off}')::boolean,
        metadata = NULLIF(metadata - 'closed_by_leaving', '{}'::jsonb)
    WHERE org_id = p_org_id
      AND client_profile_id = p_client_profile_id
      AND (metadata #>> '{closed_by_leaving,from}')::date >= p_effective_date;
  END IF;

  IF v_back_from IS NOT NULL AND v_student_id IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('d', h.effective_date, 's', h.settings_value #>> '{}')), '[]'::jsonb)
    INTO v_after
    FROM public.client_settings_history AS h
    WHERE h.org_id = p_org_id AND h.client_profile_id = p_client_profile_id AND h.setting_key = 'status';

    SELECT COALESCE(array_agg(lt.id), ARRAY[]::uuid[]) INTO v_templates
    FROM public.lesson_templates AS lt
    WHERE lt.org_id = p_org_id
      AND lt.is_active
      AND (
        EXISTS (
          SELECT 1 FROM public.lesson_template_participants AS ltp
          WHERE ltp.template_id = lt.id AND ltp.student_id = v_student_id AND ltp.valid_until IS NULL
        )
        OR (
          lt.student_id = v_student_id
          AND NOT EXISTS (SELECT 1 FROM public.lesson_template_participants AS x WHERE x.template_id = lt.id)
        )
      );

    -- One lesson at a time, each locked: the capacity and overlap checks see the lessons joined
    -- before it and a participant somebody else added.
    FOR v_lesson IN
      SELECT li.id, li.template_id, li.datetime_start, li.duration_minutes,
        li.instructor_employee_id, li.service_id,
        (li.datetime_start AT TIME ZONE 'Asia/Jerusalem') AS local_start
      FROM public.lesson_instances AS li
      WHERE li.org_id = p_org_id
        AND li.template_id = ANY(v_templates)
        AND li.status = 'scheduled'
        AND (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date >= v_back_from
        AND public.client_status_in_versions(v_before, (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date) = 'inactive'
        AND public.client_status_in_versions(v_after, (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date) = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM public.lesson_participants AS lp
          WHERE lp.lesson_instance_id = li.id
            AND (lp.student_id = v_student_id OR lp.client_profile_id = p_client_profile_id)
        )
      ORDER BY li.datetime_start, li.id
      FOR UPDATE OF li
    LOOP
      v_reason := NULL;

      SELECT other.id INTO v_overlapping
      FROM public.lesson_participants AS lp
      JOIN public.lesson_instances AS other
        ON other.id = lp.lesson_instance_id AND other.org_id = p_org_id
      WHERE lp.org_id = p_org_id
        AND (lp.student_id = v_student_id OR lp.client_profile_id = p_client_profile_id)
        AND lp.participant_status IN ('scheduled', 'attended')
        AND other.status <> 'cancelled'
        AND other.id <> v_lesson.id
        AND other.datetime_start < v_lesson.datetime_start + make_interval(mins => v_lesson.duration_minutes)
        AND other.datetime_start + make_interval(mins => other.duration_minutes) > v_lesson.datetime_start
      LIMIT 1;

      SELECT count(*) INTO v_count
      FROM public.lesson_participants AS lp
      WHERE lp.lesson_instance_id = v_lesson.id AND lp.participant_status IN ('scheduled', 'attended');

      SELECT NULLIF(isc.max_students, 0) INTO v_max
      FROM public.instructor_service_capabilities AS isc
      WHERE isc.org_id = p_org_id
        AND isc.employee_id = v_lesson.instructor_employee_id
        AND isc.service_id = v_lesson.service_id
      LIMIT 1;

      IF v_overlapping IS NOT NULL THEN
        v_reason := 'student_overlap';
      ELSIF v_count >= v_max THEN
        v_reason := 'group_full';
      END IF;

      IF v_reason IS NULL THEN
        INSERT INTO public.lesson_participants
          (org_id, lesson_instance_id, client_profile_id, student_id, participant_status, metadata)
        VALUES
          (p_org_id, v_lesson.id, p_client_profile_id, v_student_id, 'scheduled',
            jsonb_build_object('added_by', 'client_status_return'));
        v_added := v_added + 1;
      ELSE
        v_conflicts := v_conflicts || jsonb_build_object(
          'reason', v_reason,
          'lesson_instance_id', v_lesson.id,
          'template_id', v_lesson.template_id,
          'date', to_char(v_lesson.local_start, 'YYYY-MM-DD'),
          'time', to_char(v_lesson.local_start, 'HH24:MI'),
          'duration_minutes', v_lesson.duration_minutes,
          'service_id', v_lesson.service_id,
          'service_name', (SELECT svc.name FROM public."Services" AS svc WHERE svc.id = v_lesson.service_id AND svc.org_id = p_org_id),
          'instructor_employee_id', v_lesson.instructor_employee_id,
          'instructor_name', (
            SELECT NULLIF(btrim(concat_ws(' ', emp.first_name, emp.last_name)), '')
            FROM public."Employees" AS emp WHERE emp.id = v_lesson.instructor_employee_id AND emp.org_id = p_org_id
          ),
          'participant_count', v_count,
          'max_students', v_max,
          'overlapping_lesson_instance_id', v_overlapping
        );
      END IF;
    END LOOP;

    -- The regular times with no lesson. A template has one lesson a week (template_occurrence_date), so
    -- the week's lesson is not missing when it was moved, also to another week, or cancelled. The weeks after the last
    -- generated one get their lessons from the next generation.
    SELECT max((li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date) + 6 INTO v_last_generated
    FROM public.lesson_instances AS li
    WHERE li.org_id = p_org_id AND li.created_source = 'weekly_generation';

    IF v_last_generated IS NOT NULL THEN
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'reason', CASE
            WHEN EXISTS (
              SELECT 1
              FROM public.lesson_participants AS lp
              JOIN public.lesson_instances AS other
                ON other.id = lp.lesson_instance_id AND other.org_id = p_org_id
              WHERE lp.org_id = p_org_id
                AND (lp.student_id = v_student_id OR lp.client_profile_id = p_client_profile_id)
                AND lp.participant_status IN ('scheduled', 'attended')
                AND other.status <> 'cancelled'
                AND other.datetime_start < slot.starts_at + make_interval(mins => slot.duration_minutes)
                AND other.datetime_start + make_interval(mins => other.duration_minutes) > slot.starts_at
            ) THEN 'student_busy'
            WHEN EXISTS (
              SELECT 1
              FROM public.lesson_instances AS other
              WHERE other.org_id = p_org_id
                AND other.instructor_employee_id = slot.instructor_employee_id
                AND other.status <> 'cancelled'
                AND other.datetime_start < slot.starts_at + make_interval(mins => slot.duration_minutes)
                AND other.datetime_start + make_interval(mins => other.duration_minutes) > slot.starts_at
            ) THEN 'instructor_busy'
            ELSE 'not_generated'
          END,
          'template_id', slot.template_id,
          'date', to_char(slot.day, 'YYYY-MM-DD'),
          'time', to_char(slot.time_of_day, 'HH24:MI'),
          'duration_minutes', slot.duration_minutes,
          'service_id', slot.service_id,
          'service_name', svc.name,
          'instructor_employee_id', slot.instructor_employee_id,
          'instructor_name', NULLIF(btrim(concat_ws(' ', emp.first_name, emp.last_name)), '')
        )
        ORDER BY slot.starts_at, slot.template_id
      ), '[]'::jsonb)
      INTO v_missing
      FROM (
        SELECT
          lt.id AS template_id,
          day.value::date AS day,
          COALESCE(o.new_time_of_day, lt.time_of_day) AS time_of_day,
          COALESCE(o.new_duration_minutes, lt.duration_minutes) AS duration_minutes,
          COALESCE(o.new_instructor_employee_id, lt.instructor_employee_id) AS instructor_employee_id,
          COALESCE(o.new_service_id, lt.service_id) AS service_id,
          (day.value::date + COALESCE(o.new_time_of_day, lt.time_of_day)) AT TIME ZONE 'Asia/Jerusalem' AS starts_at
        FROM public.lesson_templates AS lt
        CROSS JOIN LATERAL generate_series(
          GREATEST(v_back_from, v_today, lt.valid_from)::timestamp,
          LEAST(v_last_generated, COALESCE(lt.valid_until, v_last_generated))::timestamp,
          interval '1 day'
        ) AS day(value)
        CROSS JOIN LATERAL (
          SELECT ((day.value::date - EXTRACT(dow FROM day.value)::integer)::timestamp AT TIME ZONE 'Asia/Jerusalem') AS starts_at,
            ((day.value::date - EXTRACT(dow FROM day.value)::integer + 7)::timestamp AT TIME ZONE 'Asia/Jerusalem') AS ends_at
        ) AS week
        LEFT JOIN public.lesson_template_overrides AS o
          ON o.org_id = p_org_id AND o.template_id = lt.id AND o.target_date = day.value::date
        WHERE lt.org_id = p_org_id
          AND lt.id = ANY(v_templates)
          AND lt.day_of_week = (ARRAY['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])[EXTRACT(dow FROM day.value)::integer + 1]
          AND o.override_type IS DISTINCT FROM 'cancel'
          AND public.client_status_in_versions(v_before, day.value::date) = 'inactive'
          AND public.client_status_in_versions(v_after, day.value::date) = 'active'
          AND EXISTS (
            SELECT 1 FROM public.lesson_instances AS li
            WHERE li.org_id = p_org_id AND li.created_source = 'weekly_generation'
              AND li.datetime_start >= week.starts_at AND li.datetime_start < week.ends_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.lesson_instances AS li
            WHERE li.org_id = p_org_id AND li.template_id = lt.id
              AND COALESCE(li.template_occurrence_date, (li.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date)
                BETWEEN day.value::date - EXTRACT(dow FROM day.value)::integer
                AND day.value::date - EXTRACT(dow FROM day.value)::integer + 6
          )
      ) AS slot
      LEFT JOIN public."Services" AS svc ON svc.id = slot.service_id AND svc.org_id = p_org_id
      LEFT JOIN public."Employees" AS emp ON emp.id = slot.instructor_employee_id AND emp.org_id = p_org_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'status', p_status,
    'effective_date', p_effective_date,
    'return_date', p_return_date,
    'removed_participant_count', COALESCE(cardinality(v_removed), 0),
    'deleted_lesson_count', v_deleted_lessons,
    'kept_documented_participant_ids', to_jsonb(v_kept),
    'kept_started_participant_ids', to_jsonb(v_started),
    'added_participant_count', v_added,
    'conflicts', v_conflicts,
    'missing_template_dates', v_missing,
    'lost_places', v_lost
  );
END;
$function$;

-- A client who leaves the farm from a date, in one transaction (api/_shared/client-status.js,
-- leaveClientFromDate). A suspension with no return date (set_client_profile_status), and in addition:
--   the client's places in the weekly templates end the day before, so somebody else can have them. A
--     template nobody has a place in any more ends with its last place, and the instructor's hour is free;
--   their waiting list entries stop: a new or open one is closed, and a matched one gets no more offers of
--     single lessons.
-- What it changed is kept (lesson_templates.metadata.ended_by_leaving and
-- waiting_list_entries.metadata.closed_by_leaving), so a return before the date takes all of it back.
-- SECURITY INVOKER: called by the API's service_role after ensureMembership and the role check; it
-- takes p_org_id. Execute privileges: the "Function execute privileges" section at the end.
CREATE OR REPLACE FUNCTION public.leave_client_from_date(
  p_org_id uuid,
  p_client_profile_id uuid,
  p_effective_date date,
  p_notes text DEFAULT NULL,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_change jsonb;
  v_student_id uuid;
  v_template record;
  v_last date;
  v_freed integer := 0;
  v_closed integer := 0;
BEGIN
  -- The lock of every lesson creation in the org: a running generation finishes first.
  PERFORM pg_advisory_xact_lock(hashtextextended('create_lesson:' || p_org_id::text, 0));

  v_change := public.set_client_profile_status(
    p_org_id, p_client_profile_id, 'inactive', p_effective_date, NULL, p_notes, p_actor_user_id
  );

  SELECT s.id INTO v_student_id
  FROM public.students AS s
  WHERE s.org_id = p_org_id AND s.client_profile_id = p_client_profile_id
  LIMIT 1;

  FOR v_template IN
    SELECT lt.id, lt.valid_from, lt.valid_until, lt.student_id
    FROM public.lesson_templates AS lt
    WHERE lt.org_id = p_org_id
      AND lt.is_active
      AND (lt.valid_until IS NULL OR lt.valid_until >= p_effective_date)
      AND (lt.student_id = v_student_id OR EXISTS (
        SELECT 1 FROM public.lesson_template_participants AS ltp
        WHERE ltp.org_id = p_org_id AND ltp.template_id = lt.id AND ltp.student_id = v_student_id
          AND (ltp.valid_until IS NULL OR ltp.valid_until >= p_effective_date)
      ))
    ORDER BY lt.id
    FOR UPDATE
  LOOP
    -- The place is a row here, also when the template still names its one student in the old column.
    INSERT INTO public.lesson_template_participants (org_id, template_id, student_id, valid_until)
    VALUES (p_org_id, v_template.id, v_student_id, p_effective_date - 1)
    ON CONFLICT (template_id, student_id) DO UPDATE SET valid_until = EXCLUDED.valid_until;
    v_freed := v_freed + 1;

    SELECT CASE WHEN bool_and(ltp.valid_until IS NOT NULL) THEN max(ltp.valid_until) END INTO v_last
    FROM public.lesson_template_participants AS ltp
    WHERE ltp.org_id = p_org_id AND ltp.template_id = v_template.id;

    UPDATE public.lesson_templates AS lt
    SET student_id = CASE WHEN lt.student_id = v_student_id THEN NULL ELSE lt.student_id END,
        is_active = v_last IS NULL OR v_last >= lt.valid_from,
        valid_until = CASE WHEN v_last >= lt.valid_from THEN LEAST(lt.valid_until, v_last) ELSE lt.valid_until END,
        metadata = CASE WHEN v_last IS NULL OR lt.metadata ? 'ended_by_leaving' THEN lt.metadata
          ELSE COALESCE(lt.metadata, '{}'::jsonb)
            || jsonb_build_object('ended_by_leaving', jsonb_build_object('valid_until', lt.valid_until)) END,
        updated_at = clock_timestamp()
    WHERE lt.id = v_template.id AND lt.org_id = p_org_id;
  END LOOP;

  UPDATE public.waiting_list_entries AS wle
  SET status = CASE WHEN wle.status = 'matched' THEN wle.status ELSE 'closed' END,
      accepts_one_off = CASE WHEN wle.status = 'matched' THEN false ELSE wle.accepts_one_off END,
      metadata = COALESCE(wle.metadata, '{}'::jsonb) || jsonb_build_object('closed_by_leaving', jsonb_build_object(
        'from', p_effective_date, 'status', wle.status, 'accepts_one_off', wle.accepts_one_off
      ))
  WHERE wle.org_id = p_org_id
    AND wle.client_profile_id = p_client_profile_id
    AND (wle.status IN ('new', 'open') OR (wle.status = 'matched' AND wle.accepts_one_off));
  GET DIAGNOSTICS v_closed = ROW_COUNT;

  RETURN v_change || jsonb_build_object('freed_place_count', v_freed, 'closed_waiting_count', v_closed);
END;
$function$;

-- =================================================================
-- Creating and editing a student: one transaction per user operation (api/students-list,
-- api/students-bulk-create, api/_shared/client-profiles.js). All are SECURITY INVOKER, called by the
-- API's service_role after ensureMembership and the role check, and take p_org_id: every row they
-- read or write is filtered by it. Business refusals are raised with their code as the message.
-- A client's profile row is locked first, then the student row.
-- =================================================================

-- The student of a client profile: the existing one, or a new one. In both cases the profile's
-- earlier rows without a student (forms, one-time codes, waiting list, lessons) are linked to it.
CREATE OR REPLACE FUNCTION public.ensure_student_for_client_profile(
  p_org_id uuid,
  p_client_profile_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_student public.students%ROWTYPE;
  v_created boolean := false;
BEGIN
  PERFORM 1 FROM public.client_profiles AS cp
  WHERE cp.id = p_client_profile_id AND cp.org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_profile_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_student FROM public.students AS s
  WHERE s.org_id = p_org_id AND s.client_profile_id = p_client_profile_id
  LIMIT 1;
  IF NOT FOUND THEN
    INSERT INTO public.students (org_id, client_profile_id)
    VALUES (p_org_id, p_client_profile_id)
    RETURNING * INTO v_student;
    v_created := true;
  END IF;

  UPDATE public.form_submissions AS t SET student_id = v_student.id
  WHERE t.org_id = p_org_id AND t.client_profile_id = p_client_profile_id AND t.student_id IS NULL;
  UPDATE public.otp_challenges AS t SET student_id = v_student.id
  WHERE t.org_id = p_org_id AND t.client_profile_id = p_client_profile_id AND t.student_id IS NULL;
  UPDATE public.waiting_list_entries AS t SET student_id = v_student.id
  WHERE t.org_id = p_org_id AND t.client_profile_id = p_client_profile_id AND t.student_id IS NULL;
  UPDATE public.lesson_participants AS t SET student_id = v_student.id
  WHERE t.org_id = p_org_id AND t.client_profile_id = p_client_profile_id AND t.student_id IS NULL;

  RETURN jsonb_build_object('student', to_jsonb(v_student), 'created', v_created);
END;
$function$;

-- Makes a guardian the client's primary guardian (a client has one in the student forms): the
-- former primary link is replaced. p_guardian_id NULL removes every guardian link. Returns whether
-- something changed. The guardian must belong to the same organisation.
CREATE OR REPLACE FUNCTION public.set_client_primary_guardian(
  p_org_id uuid,
  p_client_profile_id uuid,
  p_guardian_id uuid,
  p_relationship text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_primary public.client_guardians%ROWTYPE;
BEGIN
  IF p_guardian_id IS NULL THEN
    DELETE FROM public.client_guardians AS cg
    WHERE cg.org_id = p_org_id AND cg.client_profile_id = p_client_profile_id;
    RETURN FOUND;
  END IF;

  PERFORM 1 FROM public.guardians AS g WHERE g.id = p_guardian_id AND g.org_id = p_org_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guardian_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_primary FROM public.client_guardians AS cg
  WHERE cg.org_id = p_org_id AND cg.client_profile_id = p_client_profile_id
  ORDER BY cg.is_primary DESC, cg.created_at, cg.id
  LIMIT 1;

  IF v_primary.id IS NOT NULL
    AND v_primary.guardian_id = p_guardian_id
    AND v_primary.relationship = p_relationship
    AND v_primary.is_primary THEN
    RETURN false;
  END IF;

  IF v_primary.id IS NOT NULL AND v_primary.guardian_id <> p_guardian_id THEN
    DELETE FROM public.client_guardians AS cg WHERE cg.id = v_primary.id;
  END IF;

  INSERT INTO public.client_guardians (org_id, client_profile_id, guardian_id, relationship, is_primary)
  VALUES (p_org_id, p_client_profile_id, p_guardian_id, p_relationship, true)
  ON CONFLICT (org_id, client_profile_id, guardian_id) DO UPDATE
    SET relationship = EXCLUDED.relationship, is_primary = true;
  RETURN true;
END;
$function$;

-- Creates a student with everything the form holds, or nothing.
-- p_student: { profile: {client_profiles columns}, student: {students columns}, is_active,
--   special_rate (agorot or null), guardian: null | { id, relationship, first_name?, last_name? }
--   | { first_name, last_name, phone, relationship } }.
--   A guardian without an id is the org's guardian with that phone, or a new one. A guardian with an
--   id and a first_name is renamed.
-- p_request_id: the id the form keeps while it is open. A repeat returns the student that the first
--   request created (created = false) and writes nothing.
CREATE OR REPLACE FUNCTION public.create_student(
  p_org_id uuid,
  p_student jsonb,
  p_actor_user_id uuid,
  p_request_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_profile public.client_profiles%ROWTYPE;
  v_student public.students%ROWTYPE;
  v_guardian jsonb := NULLIF(p_student -> 'guardian', 'null'::jsonb);
  v_guardian_id uuid;
BEGIN
  IF p_request_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('create_student:' || p_org_id || ':' || p_request_id, 0));
    SELECT * INTO v_student FROM public.students AS s
    WHERE s.org_id = p_org_id AND s.create_request_id = p_request_id;
    IF FOUND THEN
      RETURN jsonb_build_object('student', to_jsonb(v_student), 'created', false);
    END IF;
  END IF;

  v_profile := jsonb_populate_record(NULL::public.client_profiles, p_student -> 'profile');
  IF NULLIF(v_profile.identity_number, '') IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('client_identity:' || p_org_id || ':' || v_profile.identity_number, 0));
    IF EXISTS (
      SELECT 1 FROM public.client_profiles AS cp
      WHERE cp.org_id = p_org_id AND cp.identity_number = v_profile.identity_number
    ) THEN
      RAISE EXCEPTION 'duplicate_identity_number' USING ERRCODE = '23505';
    END IF;
  END IF;

  INSERT INTO public.client_profiles
    (org_id, first_name, middle_name, last_name, identity_number, phone, email, date_of_birth, safety_note,
      default_notification_method, tags, onboarding_status, metadata)
  VALUES
    (p_org_id, v_profile.first_name, v_profile.middle_name, v_profile.last_name, v_profile.identity_number,
      v_profile.phone, v_profile.email, v_profile.date_of_birth, v_profile.safety_note,
      COALESCE(v_profile.default_notification_method, 'whatsapp'), v_profile.tags,
      COALESCE(v_profile.onboarding_status, 'not_started'), v_profile.metadata)
  RETURNING * INTO v_profile;

  v_student := jsonb_populate_record(NULL::public.students, p_student -> 'student');
  INSERT INTO public.students
    (org_id, client_profile_id, medical_provider, medical_flags, notes_internal, metadata, create_request_id)
  VALUES
    (p_org_id, v_profile.id, v_student.medical_provider, v_student.medical_flags, v_student.notes_internal,
      v_student.metadata, p_request_id)
  RETURNING * INTO v_student;

  IF v_guardian IS NOT NULL THEN
    v_guardian_id := (v_guardian ->> 'id')::uuid;
    IF v_guardian_id IS NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('guardian_phone:' || p_org_id || ':' || (v_guardian ->> 'phone'), 0));
      SELECT g.id INTO v_guardian_id FROM public.guardians AS g
      WHERE g.org_id = p_org_id AND g.phone = v_guardian ->> 'phone'
      ORDER BY g.created_at, g.id
      LIMIT 1;
      IF v_guardian_id IS NULL THEN
        INSERT INTO public.guardians (org_id, first_name, last_name, phone)
        VALUES (p_org_id, v_guardian ->> 'first_name', v_guardian ->> 'last_name', v_guardian ->> 'phone')
        RETURNING id INTO v_guardian_id;
      END IF;
    ELSIF v_guardian ? 'first_name' THEN
      UPDATE public.guardians AS g
      SET first_name = v_guardian ->> 'first_name', last_name = v_guardian ->> 'last_name'
      WHERE g.id = v_guardian_id AND g.org_id = p_org_id;
    END IF;
    PERFORM public.set_client_primary_guardian(p_org_id, v_profile.id, v_guardian_id, v_guardian ->> 'relationship');
  END IF;

  -- The student has had no lessons yet, so a personal price is in force since the beginning.
  IF NULLIF(p_student -> 'special_rate', 'null'::jsonb) IS NOT NULL THEN
    INSERT INTO public.client_settings_history
      (org_id, client_profile_id, setting_key, effective_date, settings_value, created_by)
    VALUES
      (p_org_id, v_profile.id, 'price', DATE '2000-01-01',
        jsonb_build_object('amount', p_student -> 'special_rate'), p_actor_user_id);
  END IF;

  IF p_student -> 'is_active' = 'false'::jsonb THEN
    PERFORM public.set_client_profile_status(
      p_org_id, v_profile.id, 'inactive', (now() AT TIME ZONE 'Asia/Jerusalem')::date, NULL, NULL, p_actor_user_id
    );
  END IF;

  RETURN jsonb_build_object('student', to_jsonb(v_student), 'created', true);
END;
$function$;

-- Creates many students, each one whole or not at all: a row that fails leaves nothing behind and
-- the others go on. Returns one result per row, in order: { student_id } or { error, code }.
CREATE OR REPLACE FUNCTION public.create_students(
  p_org_id uuid,
  p_students jsonb,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_row jsonb;
  v_result jsonb;
  v_results jsonb := '[]'::jsonb;
BEGIN
  FOR v_row IN SELECT item.value FROM jsonb_array_elements(p_students) WITH ORDINALITY AS item(value, position) ORDER BY item.position
  LOOP
    BEGIN
      v_result := public.create_student(p_org_id, v_row, p_actor_user_id, NULL);
      v_results := v_results || jsonb_build_object('student_id', v_result #> '{student,id}');
    EXCEPTION WHEN OTHERS THEN
      v_results := v_results || jsonb_build_object('error', SQLERRM, 'code', SQLSTATE);
    END;
  END LOOP;
  RETURN v_results;
END;
$function$;

-- Saves the fields of a student that were sent, together or not at all.
-- p_changes: { profile: {columns}, student: {columns}, metadata: {keys to merge}, is_active,
--   status_notes, price: { amount, effective_date }, guardian: { id | null, relationship } }. A missing key is not
--   touched. The status applies from today, and only when it differs; so does the price on its date.
-- p_expected_updated_at: the updated_at the user's form was opened with, the later of the student's
--   and the profile's. When the row moved since, nothing is written: { outcome: 'version_conflict' }.
CREATE OR REPLACE FUNCTION public.update_student(
  p_org_id uuid,
  p_student_id uuid,
  p_changes jsonb,
  p_expected_updated_at timestamptz,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_profile public.client_profiles%ROWTYPE;
  v_new_profile public.client_profiles%ROWTYPE;
  v_student public.students%ROWTYPE;
  v_new_student public.students%ROWTYPE;
  v_profile_id uuid;
  v_changed text[] := ARRAY[]::text[];
  v_profile_changed text[];
  v_status_change jsonb;
  v_guardian jsonb := p_changes -> 'guardian';
  v_guardian_before jsonb;
  v_guardian_changed boolean := false;
  v_price jsonb := p_changes -> 'price';
  v_price_before jsonb;
  v_current timestamptz;
BEGIN
  SELECT s.client_profile_id INTO v_profile_id
  FROM public.students AS s
  WHERE s.id = p_student_id AND s.org_id = p_org_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'student_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_profile FROM public.client_profiles AS cp
  WHERE cp.id = v_profile_id AND cp.org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_profile_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_student FROM public.students AS s
  WHERE s.id = p_student_id AND s.org_id = p_org_id
  FOR UPDATE;

  v_current := GREATEST(v_student.updated_at, v_profile.updated_at);
  IF p_expected_updated_at IS NOT NULL AND p_expected_updated_at <> v_current THEN
    RETURN jsonb_build_object('outcome', 'version_conflict', 'updated_at', v_current);
  END IF;

  -- The profile
  v_new_profile := jsonb_populate_record(v_profile, COALESCE(p_changes -> 'profile', '{}'::jsonb));
  IF NULLIF(v_new_profile.identity_number, '') IS NOT NULL
    AND v_new_profile.identity_number IS DISTINCT FROM v_profile.identity_number THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('client_identity:' || p_org_id || ':' || v_new_profile.identity_number, 0));
    IF EXISTS (
      SELECT 1 FROM public.client_profiles AS cp
      WHERE cp.org_id = p_org_id AND cp.identity_number = v_new_profile.identity_number AND cp.id <> v_profile.id
    ) THEN
      RAISE EXCEPTION 'duplicate_identity_number' USING ERRCODE = '23505';
    END IF;
  END IF;
  SELECT COALESCE(array_agg(field.key ORDER BY field.key), ARRAY[]::text[]) INTO v_profile_changed
  FROM jsonb_object_keys(COALESCE(p_changes -> 'profile', '{}'::jsonb)) AS field(key)
  WHERE to_jsonb(v_new_profile) -> field.key IS DISTINCT FROM to_jsonb(v_profile) -> field.key;
  IF cardinality(v_profile_changed) > 0 THEN
    UPDATE public.client_profiles AS cp SET
      first_name = v_new_profile.first_name,
      middle_name = v_new_profile.middle_name,
      last_name = v_new_profile.last_name,
      identity_number = v_new_profile.identity_number,
      phone = v_new_profile.phone,
      email = v_new_profile.email,
      date_of_birth = v_new_profile.date_of_birth,
      safety_note = v_new_profile.safety_note,
      default_notification_method = v_new_profile.default_notification_method,
      tags = v_new_profile.tags,
      onboarding_status = v_new_profile.onboarding_status,
      updated_at = clock_timestamp()
    WHERE cp.id = v_profile.id AND cp.org_id = p_org_id;
    v_changed := v_changed || v_profile_changed;
  END IF;

  -- The status, from today
  IF p_changes ? 'is_active' THEN
    IF (p_changes ->> 'is_active')::boolean IS DISTINCT FROM (
      SELECT cst.is_active FROM public.client_status_today AS cst
      WHERE cst.org_id = p_org_id AND cst.client_profile_id = v_profile.id
    ) THEN
      v_status_change := public.set_client_profile_status(
        p_org_id, v_profile.id,
        CASE WHEN (p_changes ->> 'is_active')::boolean THEN 'active' ELSE 'inactive' END,
        (now() AT TIME ZONE 'Asia/Jerusalem')::date, NULL, p_changes ->> 'status_notes', p_actor_user_id
      );
      v_changed := v_changed || 'is_active'::text;
    END IF;
  END IF;

  -- The personal price, from its date
  IF v_price IS NOT NULL THEN
    SELECT h.settings_value -> 'amount' INTO v_price_before
    FROM public.client_settings_history AS h
    WHERE h.org_id = p_org_id AND h.client_profile_id = v_profile.id AND h.setting_key = 'price'
      AND h.effective_date <= (v_price ->> 'effective_date')::date
    ORDER BY h.effective_date DESC
    LIMIT 1;
    IF NULLIF(v_price_before, 'null'::jsonb) IS DISTINCT FROM NULLIF(v_price -> 'amount', 'null'::jsonb) THEN
      INSERT INTO public.client_settings_history
        (org_id, client_profile_id, setting_key, effective_date, settings_value, created_by)
      VALUES
        (p_org_id, v_profile.id, 'price', (v_price ->> 'effective_date')::date,
          jsonb_build_object('amount', v_price -> 'amount'), p_actor_user_id)
      ON CONFLICT (org_id, client_profile_id, setting_key, effective_date) DO UPDATE
        SET settings_value = EXCLUDED.settings_value,
            notes = EXCLUDED.notes,
            created_by = EXCLUDED.created_by,
            created_at = now();
      v_changed := v_changed || 'special_rate'::text;
    END IF;
  END IF;

  -- The guardian
  IF v_guardian IS NOT NULL THEN
    SELECT jsonb_build_object('guardian_id', cg.guardian_id, 'relationship', cg.relationship) INTO v_guardian_before
    FROM public.client_guardians AS cg
    WHERE cg.org_id = p_org_id AND cg.client_profile_id = v_profile.id
    ORDER BY cg.is_primary DESC, cg.created_at, cg.id
    LIMIT 1;
    v_guardian_changed := public.set_client_primary_guardian(
      p_org_id, v_profile.id, (v_guardian ->> 'id')::uuid, v_guardian ->> 'relationship'
    );
    IF v_guardian_changed THEN
      v_changed := v_changed || 'guardian'::text;
    END IF;
  END IF;

  -- The student row; it also carries the version of the price and the guardian
  v_new_student := jsonb_populate_record(v_student, COALESCE(p_changes -> 'student', '{}'::jsonb));
  v_changed := v_changed || ARRAY(
    SELECT field.key
    FROM jsonb_object_keys(COALESCE(p_changes -> 'student', '{}'::jsonb)) AS field(key)
    WHERE to_jsonb(v_new_student) -> field.key IS DISTINCT FROM to_jsonb(v_student) -> field.key
    ORDER BY field.key
  );
  IF p_changes -> 'metadata' ? 'intake_notes'
    AND p_changes -> 'metadata' -> 'intake_notes' IS DISTINCT FROM v_student.metadata -> 'intake_notes' THEN
    v_changed := v_changed || 'intake_notes'::text;
  END IF;
  IF cardinality(v_changed) > 0 THEN
    UPDATE public.students AS s SET
      medical_provider = v_new_student.medical_provider,
      medical_flags = v_new_student.medical_flags,
      notes_internal = v_new_student.notes_internal,
      metadata = COALESCE(NULLIF(s.metadata, 'null'::jsonb), '{}'::jsonb) || COALESCE(p_changes -> 'metadata', '{}'::jsonb),
      updated_at = clock_timestamp()
    WHERE s.id = v_student.id AND s.org_id = p_org_id;
  END IF;

  RETURN jsonb_build_object(
    'outcome', 'saved',
    'changed_fields', to_jsonb(v_changed),
    'status_change', v_status_change,
    'guardian_before', CASE WHEN v_guardian_changed THEN v_guardian_before END
  );
END;
$function$;

-- =================================================================
-- Lists filtered and paged in the database (docs/project-rules/40, "The roster list"): the API
-- never sends every id of an organisation in a request URL.
-- =================================================================

-- The client profiles list (GET /api/client-profiles): total, and the page's profile ids with the
-- student id. p_kind: 'non_student', 'student' or 'all'. p_one_time: only clients created as
-- one-time customers, or with a lesson or a form, and with no open waiting-list entry. Every term of p_search_terms (lower case) must appear in the
-- joined text; an anonymized profile's identity number, phone and email never match.
CREATE OR REPLACE FUNCTION public.list_client_profiles(
  p_org_id uuid,
  p_kind text DEFAULT 'non_student',
  p_one_time boolean DEFAULT false,
  p_search_terms text[] DEFAULT NULL,
  p_limit integer DEFAULT NULL,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  WITH filtered AS (
    SELECT cp.id, s.id AS student_id,
      row_number() OVER (
        ORDER BY cp.first_name COLLATE "he-x-icu", cp.last_name COLLATE "he-x-icu", cp.id
      ) AS position
    FROM public.client_profiles AS cp
    LEFT JOIN public.students AS s ON s.org_id = p_org_id AND s.client_profile_id = cp.id
    WHERE cp.org_id = p_org_id
      AND (p_kind = 'all' OR (p_kind = 'student') = (s.id IS NOT NULL))
      AND (
        NOT COALESCE(p_one_time, false)
        OR (
          (
            cp.metadata ->> 'source' = 'one_time_customer_manual_create'
            OR EXISTS (SELECT 1 FROM public.lesson_participants AS lp WHERE lp.org_id = p_org_id AND lp.client_profile_id = cp.id)
            OR EXISTS (SELECT 1 FROM public.form_submissions AS fs WHERE fs.org_id = p_org_id AND fs.client_profile_id = cp.id)
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.waiting_list_entries AS wle
            WHERE wle.org_id = p_org_id AND wle.client_profile_id = cp.id AND wle.status IN ('new', 'open')
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(COALESCE(p_search_terms, ARRAY[]::text[])) AS term
        WHERE strpos(
          lower(concat_ws(' ',
            nullif(cp.first_name, ''),
            nullif(cp.middle_name, ''),
            nullif(cp.last_name, ''),
            CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.identity_number, '') END,
            CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.phone, '') END,
            CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.email, '') END
          )),
          term
        ) = 0
      )
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM filtered),
    'rows', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', f.id, 'student_id', f.student_id) ORDER BY f.position)
      FROM filtered AS f
      WHERE f.position > GREATEST(COALESCE(p_offset, 0), 0)
        AND (p_limit IS NULL OR f.position <= GREATEST(COALESCE(p_offset, 0), 0) + p_limit)
    ), '[]'::jsonb)
  );
$function$;

-- "Documented but not confirmed" (GET /api/session-reports?mode=pending): participants with a
-- session report whose attendance is still unmarked, on past lessons. The latest p_limit, and how
-- many there are.
CREATE OR REPLACE FUNCTION public.list_documented_unconfirmed_reports(
  p_org_id uuid,
  p_instructor_employee_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 200
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  WITH matching AS (
    SELECT
      lp.id AS lesson_participant_id,
      lp.participant_status,
      lp.student_id,
      NULLIF(btrim(concat_ws(' ', cp.first_name, cp.last_name)), '') AS student_name,
      li.id AS lesson_instance_id,
      li.datetime_start AS lesson_datetime_start,
      li.instructor_employee_id,
      NULLIF(btrim(concat_ws(' ', employee.first_name, employee.last_name)), '') AS instructor_name,
      service.id AS service_id,
      service.name AS service_name,
      report.id AS report_id,
      report.submitted_at AS report_submitted_at
    FROM public.form_submissions AS report
    JOIN public.lesson_participants AS lp
      ON lp.id = report.lesson_participant_id AND lp.org_id = p_org_id
    JOIN public.lesson_instances AS li
      ON li.id = lp.lesson_instance_id AND li.org_id = p_org_id
    JOIN public."Services" AS service
      ON service.id = li.service_id AND service.org_id = p_org_id
    LEFT JOIN public.client_profiles AS cp
      ON cp.id = lp.client_profile_id AND cp.org_id = p_org_id
    LEFT JOIN public."Employees" AS employee
      ON employee.id = li.instructor_employee_id AND employee.org_id = p_org_id
    WHERE report.org_id = p_org_id
      AND report.source = 'internal'
      AND report.is_legacy = false
      AND report.voided_at IS NULL
      AND lp.participant_status = 'scheduled'
      AND li.status <> 'cancelled'
      AND li.datetime_start <= now()
      AND service.report_form_id IS NOT NULL
      AND COALESCE(li.metadata -> 'import' ->> 'exclude_from_pending_reports', 'false') <> 'true'
      AND (p_instructor_employee_id IS NULL OR li.instructor_employee_id = p_instructor_employee_id)
  ),
  latest AS (
    SELECT * FROM matching
    ORDER BY lesson_datetime_start DESC, lesson_participant_id
    LIMIT GREATEST(COALESCE(p_limit, 200), 1)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM matching),
    'rows', COALESCE((
      SELECT jsonb_agg(to_jsonb(latest) ORDER BY latest.lesson_datetime_start DESC, latest.lesson_participant_id)
      FROM latest
    ), '[]'::jsonb)
  );
$function$;

-- The student tag catalog ("Settings", key 'student_tags'): one change at a time on the catalog as
-- it is now, so two users do not undo each other. p_action: 'create' (p_name), 'rename' (p_tag_id,
-- p_name) or 'delete' (p_tag_id), which also takes the tag off every client. Raises tag_not_found
-- and tag_already_exists; deleting a tag that is gone still cleans the clients.
CREATE OR REPLACE FUNCTION public.change_student_tags(
  p_org_id uuid,
  p_action text,
  p_tag_id text DEFAULT NULL,
  p_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_value jsonb;
  v_tags jsonb;
  v_tag jsonb;
  v_updated integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('student_tags:' || p_org_id, 0));
  SELECT st.settings_value INTO v_value FROM public."Settings" AS st
  WHERE st.org_id = p_org_id AND st.key = 'student_tags'
  FOR UPDATE;
  IF jsonb_typeof(v_value) = 'object' THEN
    v_value := v_value -> 'tags';
  END IF;
  -- An old entry that is a plain text is its own id and name.
  SELECT COALESCE(jsonb_agg(
    CASE WHEN jsonb_typeof(item.value) = 'string'
      THEN jsonb_build_object('id', item.value, 'name', item.value)
      ELSE item.value END
    ORDER BY item.position
  ), '[]'::jsonb)
  INTO v_tags
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_value) = 'array' THEN v_value ELSE '[]'::jsonb END)
    WITH ORDINALITY AS item(value, position)
  WHERE jsonb_typeof(item.value) IN ('string', 'object');

  IF p_action NOT IN ('create', 'rename', 'delete') THEN
    RAISE EXCEPTION 'invalid_tag_action' USING ERRCODE = '22023';
  END IF;

  IF p_action IN ('rename', 'delete') THEN
    SELECT item.value INTO v_tag FROM jsonb_array_elements(v_tags) AS item(value) WHERE item.value ->> 'id' = p_tag_id;
    IF v_tag IS NULL AND p_action = 'rename' THEN
      RAISE EXCEPTION 'tag_not_found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  IF p_action IN ('create', 'rename') THEN
    IF NULLIF(btrim(p_name), '') IS NULL THEN
      RAISE EXCEPTION 'missing_tag_name' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_tags) AS item(value)
      WHERE lower(btrim(item.value ->> 'name')) = lower(btrim(p_name))
        AND (p_action = 'create' OR item.value ->> 'id' <> p_tag_id)
    ) THEN
      RAISE EXCEPTION 'tag_already_exists' USING ERRCODE = '23505';
    END IF;
  END IF;

  IF p_action = 'create' THEN
    v_tag := jsonb_build_object('id', gen_random_uuid(), 'name', btrim(p_name));
    v_tags := v_tags || v_tag;
  ELSIF p_action = 'rename' THEN
    v_tag := v_tag || jsonb_build_object('name', btrim(p_name));
    SELECT jsonb_agg(CASE WHEN item.value ->> 'id' = p_tag_id THEN v_tag ELSE item.value END ORDER BY item.position)
    INTO v_tags
    FROM jsonb_array_elements(v_tags) WITH ORDINALITY AS item(value, position);
  ELSE
    SELECT COALESCE(jsonb_agg(item.value ORDER BY item.position), '[]'::jsonb) INTO v_tags
    FROM jsonb_array_elements(v_tags) WITH ORDINALITY AS item(value, position)
    WHERE item.value ->> 'id' IS DISTINCT FROM p_tag_id;
    UPDATE public.client_profiles AS cp
    SET tags = ARRAY(SELECT kept.id FROM unnest(cp.tags) WITH ORDINALITY AS kept(id, position)
                     WHERE kept.id::text <> lower(p_tag_id) ORDER BY kept.position),
        updated_at = clock_timestamp()
    WHERE cp.org_id = p_org_id AND lower(p_tag_id) = ANY(cp.tags::text[]);
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  END IF;

  INSERT INTO public."Settings" (org_id, key, settings_value)
  VALUES (p_org_id, 'student_tags', v_tags)
  ON CONFLICT (org_id, key) DO UPDATE SET settings_value = EXCLUDED.settings_value, updated_at = now();

  RETURN jsonb_build_object('tags', v_tags, 'tag', v_tag, 'students_updated', v_updated);
END;
$function$;

-- =================================================================
-- One lesson and its participants, in one transaction (api/_shared/lesson-create.js)
-- =================================================================
-- p_lesson: datetime_start, duration_minutes, instructor_employee_id, service_id, template_id,
-- status, documentation_status, created_source, metadata. p_participants: [{ client_profile_id,
-- student_id, agreed_price_agorot }]; the last one is the price typed for this lesson, or null.
-- Returns { outcome, ... }:
--   'created' / 'existing' with lesson: the same p_idempotency_key returns the same lesson.
--   'suspended' with clients: a client whose status on the lesson's local date is inactive.
--   'conflict' with conflicts: the instructor or a client is in an overlapping lesson that is not in
--     p_acknowledged_instance_ids (the overlaps the user saw and chose to continue past).
-- Creations of one org run one after the other, so two requests cannot both miss the other's lesson.
-- SECURITY INVOKER; the caller checked that the instructor, service, template and students are of
-- p_org_id.
CREATE OR REPLACE FUNCTION public.create_lesson_with_participants(
  p_org_id uuid,
  p_lesson jsonb,
  p_participants jsonb,
  p_idempotency_key text,
  p_acknowledged_instance_ids uuid[],
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_key text := NULLIF(trim(p_idempotency_key), '');
  v_start timestamptz := (p_lesson ->> 'datetime_start')::timestamptz;
  v_minutes integer := (p_lesson ->> 'duration_minutes')::integer;
  v_end timestamptz;
  v_date date;
  v_instructor uuid := (p_lesson ->> 'instructor_employee_id')::uuid;
  v_lesson public.lesson_instances%ROWTYPE;
  v_profiles uuid[];
  v_rows jsonb;
BEGIN
  v_end := v_start + make_interval(mins => v_minutes);
  v_date := (v_start AT TIME ZONE 'Asia/Jerusalem')::date;

  PERFORM pg_advisory_xact_lock(hashtextextended('create_lesson:' || p_org_id::text, 0));

  IF v_key IS NOT NULL THEN
    SELECT * INTO v_lesson
    FROM public.lesson_instances
    WHERE org_id = p_org_id AND idempotency_key = v_key;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'existing', 'lesson', to_jsonb(v_lesson));
    END IF;
  END IF;

  SELECT array_agg(DISTINCT p.client_profile_id) INTO v_profiles
  FROM jsonb_to_recordset(p_participants) AS p(client_profile_id uuid);
  IF v_profiles IS NULL THEN
    RAISE EXCEPTION 'missing_participants' USING ERRCODE = '22023';
  END IF;

  -- Held until the end, so a suspension (which locks the profile) waits and then sees this lesson.
  PERFORM 1 FROM public.client_profiles
  WHERE org_id = p_org_id AND id = ANY(v_profiles)
  ORDER BY id
  FOR SHARE;
  IF (SELECT count(*) FROM public.client_profiles WHERE org_id = p_org_id AND id = ANY(v_profiles))
    <> cardinality(v_profiles) THEN
    RAISE EXCEPTION 'client_profile_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT jsonb_agg(jsonb_build_object('client_profile_id', c.id, 'name', concat_ws(' ', c.first_name, c.last_name)))
  INTO v_rows
  FROM public.client_profiles AS c
  WHERE c.org_id = p_org_id
    AND c.id = ANY(v_profiles)
    AND (
      SELECT h.settings_value #>> '{}'
      FROM public.client_settings_history AS h
      WHERE h.org_id = p_org_id
        AND h.client_profile_id = c.id
        AND h.setting_key = 'status'
        AND h.effective_date <= v_date
      ORDER BY h.effective_date DESC
      LIMIT 1
    ) = 'inactive';
  IF v_rows IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'suspended', 'clients', v_rows);
  END IF;

  WITH overlapping AS (
    SELECT li.id, li.datetime_start, li.duration_minutes, li.instructor_employee_id
    FROM public.lesson_instances AS li
    WHERE li.org_id = p_org_id
      AND li.status <> 'cancelled'
      AND li.datetime_start > v_start - interval '1 day'
      AND li.datetime_start < v_end
      AND li.datetime_start + make_interval(mins => li.duration_minutes) > v_start
      AND NOT (li.id = ANY(COALESCE(p_acknowledged_instance_ids, ARRAY[]::uuid[])))
  ),
  found AS (
    SELECT 'instructor_overlap' AS type, o.id, o.datetime_start, o.duration_minutes,
      concat_ws(' ', e.first_name, e.last_name) AS name, NULL::uuid AS client_profile_id
    FROM overlapping AS o
    JOIN public."Employees" AS e ON e.id = o.instructor_employee_id AND e.org_id = p_org_id
    WHERE o.instructor_employee_id = v_instructor
    UNION ALL
    SELECT 'client_profile_overlap', o.id, o.datetime_start, o.duration_minutes,
      concat_ws(' ', c.first_name, c.last_name), c.id
    FROM overlapping AS o
    JOIN public.lesson_participants AS lp
      ON lp.lesson_instance_id = o.id
     AND lp.org_id = p_org_id
     AND lp.participant_status IN ('scheduled', 'attended')
    JOIN public.client_profiles AS c ON c.id = lp.client_profile_id AND c.org_id = p_org_id
    WHERE lp.client_profile_id = ANY(v_profiles)
  )
  SELECT jsonb_agg(jsonb_build_object(
    'type', f.type, 'instance_id', f.id, 'datetime_start', f.datetime_start,
    'duration_minutes', f.duration_minutes, 'name', f.name, 'client_profile_id', f.client_profile_id
  ) ORDER BY f.datetime_start, f.type DESC, f.name)
  INTO v_rows
  FROM found AS f;
  IF v_rows IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'conflict', 'conflicts', v_rows);
  END IF;

  INSERT INTO public.lesson_instances (
    org_id, template_id, datetime_start, duration_minutes, instructor_employee_id, service_id, status,
    documentation_status, created_source, metadata, idempotency_key, created_by, updated_by
  )
  VALUES (
    p_org_id, (p_lesson ->> 'template_id')::uuid, v_start, v_minutes, v_instructor, (p_lesson ->> 'service_id')::uuid,
    COALESCE(p_lesson ->> 'status', 'scheduled'), COALESCE(p_lesson ->> 'documentation_status', 'undocumented'),
    COALESCE(p_lesson ->> 'created_source', 'one_time'), COALESCE(p_lesson -> 'metadata', '{}'::jsonb), v_key,
    p_actor_user_id, p_actor_user_id
  )
  RETURNING * INTO v_lesson;

  INSERT INTO public.lesson_participants
    (org_id, lesson_instance_id, client_profile_id, student_id, participant_status, metadata, agreed_price_agorot)
  SELECT p_org_id, v_lesson.id, p.client_profile_id, p.student_id, 'scheduled', '{}'::jsonb, p.agreed_price_agorot
  FROM jsonb_to_recordset(p_participants) AS p(client_profile_id uuid, student_id uuid, agreed_price_agorot integer);

  RETURN jsonb_build_object('outcome', 'created', 'lesson', to_jsonb(v_lesson));
END;
$function$;

-- =================================================================
-- Weekly templates: generated lessons and template changes (api/calendar-generate,
-- api/lesson-templates)
-- =================================================================
-- Writes the lessons a calendar generation planned, each with all its participants or not at all.
-- p_lessons: [{ template_id, template_updated_at, occurrence_date, datetime_start, duration_minutes,
--   instructor_employee_id, service_id, override_id, metadata,
--   participants: [{ student_id, client_profile_id }] }].
-- Returns one entry per lesson, in the same order, with an outcome:
--   'created' with lesson_instance_id and participants [{ id, student_id }];
--   'exists': the template already has a lesson in that week (lesson_instances.template_occurrence_date);
--   'changed': since the plan was made the template was changed or ended, a client was suspended on
--     the date, or the instructor or a client got an overlapping lesson;
--   'failed' with step ('lesson' or 'participants') and error: nothing of that lesson was written.
-- One failed lesson does not stop the others. Runs of one org, and create_lesson_with_participants,
-- wait for each other (the same lock).
CREATE OR REPLACE FUNCTION public.create_generated_lessons(
  p_org_id uuid,
  p_lessons jsonb,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_lesson jsonb;
  v_results jsonb := '[]'::jsonb;
  v_result jsonb;
  v_step text;
  v_template uuid;
  v_date date;
  v_week date;
  v_start timestamptz;
  v_end timestamptz;
  v_profiles uuid[];
  v_id uuid;
  v_templates jsonb;
  v_taken text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('create_lesson:' || p_org_id::text, 0));

  -- The templates and clients of the whole list are read once and held to the end, so a change of a
  -- template or of a client's status waits and then sees these lessons.
  SELECT COALESCE(jsonb_object_agg(lt.id, lt.updated_at), '{}'::jsonb) INTO v_templates
  FROM (
    SELECT id, updated_at FROM public.lesson_templates
    WHERE org_id = p_org_id
      AND is_active
      AND id IN (SELECT (l.value ->> 'template_id')::uuid FROM jsonb_array_elements(p_lessons) AS l(value))
    ORDER BY id
    FOR SHARE
  ) AS lt;
  PERFORM 1 FROM public.client_profiles
  WHERE org_id = p_org_id
    AND id IN (
      SELECT (p.value ->> 'client_profile_id')::uuid
      FROM jsonb_array_elements(p_lessons) AS l(value)
      CROSS JOIN LATERAL jsonb_array_elements(l.value -> 'participants') AS p(value)
    )
  ORDER BY id
  FOR SHARE;
  -- The weeks (by their Sunday) in which these templates already have a lesson.
  SELECT COALESCE(array_agg(DISTINCT li.template_id || '|'
    || (li.template_occurrence_date - EXTRACT(dow FROM li.template_occurrence_date)::integer)), ARRAY[]::text[])
  INTO v_taken
  FROM public.lesson_instances AS li
  WHERE li.org_id = p_org_id
    AND li.template_id IN (SELECT (l.value ->> 'template_id')::uuid FROM jsonb_array_elements(p_lessons) AS l(value))
    AND li.template_occurrence_date BETWEEN
      (SELECT min((l.value ->> 'occurrence_date')::date) - 6 FROM jsonb_array_elements(p_lessons) AS l(value))
      AND (SELECT max((l.value ->> 'occurrence_date')::date) + 6 FROM jsonb_array_elements(p_lessons) AS l(value));

  FOR v_lesson IN SELECT value FROM jsonb_array_elements(p_lessons) LOOP
    v_result := NULL;
    v_step := 'lesson';
    BEGIN
      v_template := (v_lesson ->> 'template_id')::uuid;
      v_date := (v_lesson ->> 'occurrence_date')::date;
      v_week := v_date - EXTRACT(dow FROM v_date)::integer;
      v_start := (v_lesson ->> 'datetime_start')::timestamptz;
      v_end := v_start + make_interval(mins => (v_lesson ->> 'duration_minutes')::integer);
      SELECT COALESCE(array_agg((p.value ->> 'client_profile_id')::uuid), ARRAY[]::uuid[]) INTO v_profiles
      FROM jsonb_array_elements(COALESCE(v_lesson -> 'participants', '[]'::jsonb)) AS p(value);

      IF (v_templates ->> v_template::text)::timestamptz
        IS DISTINCT FROM (v_lesson ->> 'template_updated_at')::timestamptz THEN
        v_result := jsonb_build_object('outcome', 'changed');
      ELSIF v_template || '|' || v_week = ANY(v_taken) THEN
        v_result := jsonb_build_object('outcome', 'exists');
      END IF;

      IF v_result IS NULL AND (
        EXISTS (
          SELECT 1 FROM unnest(v_profiles) AS profile(id)
          WHERE (
            SELECT h.settings_value #>> '{}'
            FROM public.client_settings_history AS h
            WHERE h.org_id = p_org_id
              AND h.client_profile_id = profile.id
              AND h.setting_key = 'status'
              AND h.effective_date <= v_date
            ORDER BY h.effective_date DESC
            LIMIT 1
          ) = 'inactive'
        )
        OR EXISTS (
          SELECT 1 FROM public.lesson_instances AS li
          WHERE li.org_id = p_org_id
            AND li.status <> 'cancelled'
            AND li.datetime_start > v_start - interval '1 day'
            AND li.datetime_start < v_end
            AND li.datetime_start + make_interval(mins => li.duration_minutes) > v_start
            AND (
              li.instructor_employee_id = (v_lesson ->> 'instructor_employee_id')::uuid
              OR EXISTS (
                SELECT 1 FROM public.lesson_participants AS lp
                WHERE lp.org_id = p_org_id
                  AND lp.lesson_instance_id = li.id
                  AND lp.client_profile_id = ANY(v_profiles)
                  AND lp.participant_status IN ('scheduled', 'attended')
              )
            )
        )
      ) THEN
        v_result := jsonb_build_object('outcome', 'changed');
      END IF;

      IF v_result IS NULL THEN
        INSERT INTO public.lesson_instances (
          org_id, template_id, template_occurrence_date, datetime_start, duration_minutes,
          instructor_employee_id, service_id, status, documentation_status, created_source,
          applied_override_id, metadata, created_by
        )
        VALUES (
          p_org_id, v_template, v_date, v_start, (v_lesson ->> 'duration_minutes')::integer,
          (v_lesson ->> 'instructor_employee_id')::uuid, (v_lesson ->> 'service_id')::uuid,
          'scheduled', 'undocumented', 'weekly_generation',
          (v_lesson ->> 'override_id')::uuid, v_lesson -> 'metadata', p_actor_user_id
        )
        ON CONFLICT (org_id, template_id, template_occurrence_date)
          WHERE template_occurrence_date IS NOT NULL DO NOTHING
        RETURNING id INTO v_id;

        IF v_id IS NULL THEN
          v_result := jsonb_build_object('outcome', 'exists');
        ELSE
          v_step := 'participants';
          WITH added AS (
            INSERT INTO public.lesson_participants
              (org_id, lesson_instance_id, client_profile_id, student_id, participant_status, metadata)
            SELECT p_org_id, v_id, (p.value ->> 'client_profile_id')::uuid, (p.value ->> 'student_id')::uuid,
              'scheduled', (v_lesson -> 'metadata') - 'generated_from_template' - 'applied_override_id'
            FROM jsonb_array_elements(COALESCE(v_lesson -> 'participants', '[]'::jsonb)) AS p(value)
            RETURNING id, student_id
          )
          SELECT jsonb_build_object(
            'outcome', 'created',
            'lesson_instance_id', v_id,
            'participants', COALESCE(jsonb_agg(jsonb_build_object('id', added.id, 'student_id', added.student_id)), '[]'::jsonb)
          )
          INTO v_result
          FROM added;
          v_taken := v_taken || (v_template || '|' || v_week);
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_result := jsonb_build_object('outcome', 'failed', 'step', v_step, 'error', SQLERRM);
    END;
    v_results := v_results || v_result;
  END LOOP;

  RETURN v_results;
END;
$function$;

-- Creates (p_template_id NULL) or changes a weekly template in one transaction: the template's
-- fields, its students, the student of a waiting-list entry or of a client, and the lessons already
-- generated from it. Any error undoes all of it.
--   p_template: the columns to write (all of them for a new template; NULL or {} for none).
--   p_enrollment: { client_profile_id, waiting_list_entry_id }. The entry must still be new or open and
--     becomes 'matched'. With no p_add_student_ids the student is the entry's, or the client's (created
--     when missing). A suspended client of an entry is active again from today.
--   p_future_lessons: what to do with the future lessons of the template that the change touches:
--     'keep', 'apply', or NULL. With NULL and such lessons nothing is written, and the answer is
--     { choice_required: true, affected_lesson_count, kept_lesson_count }.
-- "Touches": the template ends (is_active false, or a new valid_until before the lesson), a student
-- leaves or joins it, or its day, time, instructor or service changes (then only lessons that are still in the
-- template's old place, from the new valid_from). A lesson is changed only while it is scheduled, not
-- started, and the participants concerned are unmarked, with no form submission and no line sent to a
-- fund, as in set_client_profile_status; the others stay and are counted in kept_lesson_count.
-- 'apply' removes the students (and a lesson left with none), or moves the lesson inside its week; a
-- student who is not active on the new day leaves the lesson, and one who is only now active enters it. A
-- lesson that cannot move (an overlap, a skipped clock hour, outside the template's dates) stays and is
-- listed in unmoved. A student who joins enters the lessons in the template's place (or at its exception
-- for the date) that nobody was marked or documented in; the others count in kept_lesson_count. One
-- that the student cannot enter is listed in not_joined with the reason: already_participant,
-- client_suspended, student_overlap, group_full or lesson_not_moved. A return from a suspension enters
-- the client_suspended ones (set_client_profile_status).
CREATE OR REPLACE FUNCTION public.save_lesson_template(
  p_org_id uuid,
  p_template_id uuid,
  p_template jsonb,
  p_add_student_ids uuid[],
  p_remove_student_ids uuid[],
  p_enrollment jsonb,
  p_future_lessons text,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_days constant text[] := ARRAY['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  v_zone constant text := 'Asia/Jerusalem';
  v_changes jsonb := COALESCE(p_template, '{}'::jsonb);
  v_add uuid[] := COALESCE(p_add_student_ids, ARRAY[]::uuid[]);
  v_remove uuid[] := COALESCE(p_remove_student_ids, ARRAY[]::uuid[]);
  v_old public.lesson_templates%ROWTYPE;
  v_new public.lesson_templates%ROWTYPE;
  v_entry public.waiting_list_entries%ROWTYPE;
  v_entry_id uuid := (p_enrollment ->> 'waiting_list_entry_id')::uuid;
  v_profile_id uuid := (p_enrollment ->> 'client_profile_id')::uuid;
  v_ensured jsonb;
  v_reactivated boolean := false;
  v_returns boolean := false;
  v_join_profiles uuid[] := ARRAY[]::uuid[];
  v_join_lessons uuid[] := ARRAY[]::uuid[];
  v_joined integer := 0;
  v_not_joined jsonb := '[]'::jsonb;
  v_reason text;
  v_max integer;
  v_ends boolean := false;
  v_moves boolean := false;
  v_lesson_ids uuid[] := ARRAY[]::uuid[];
  v_ended_ids uuid[] := ARRAY[]::uuid[];
  v_leave_ids uuid[] := ARRAY[]::uuid[];
  v_leave_lessons uuid[] := ARRAY[]::uuid[];
  v_move_ids uuid[] := ARRAY[]::uuid[];
  v_kept integer := 0;
  v_affected integer := 0;
  v_removed integer := 0;
  v_deleted integer := 0;
  v_moved integer := 0;
  v_unmoved jsonb := '[]'::jsonb;
  v_away uuid[];
  v_emptied uuid[] := ARRAY[]::uuid[];
  v_back jsonb := '[]'::jsonb;
  v_count integer;
  v_lesson record;
  v_date date;
  v_start timestamptz;
  v_end timestamptz;
  v_minutes integer;
BEGIN
  IF p_future_lessons IS NOT NULL AND p_future_lessons NOT IN ('keep', 'apply') THEN
    RAISE EXCEPTION 'invalid_future_lessons' USING ERRCODE = '22023';
  END IF;

  -- The lock of every lesson creation in the org: a running generation finishes first.
  PERFORM pg_advisory_xact_lock(hashtextextended('create_lesson:' || p_org_id::text, 0));

  IF p_template_id IS NOT NULL THEN
    SELECT * INTO v_old FROM public.lesson_templates
    WHERE id = p_template_id AND org_id = p_org_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'lesson_template_not_found' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  v_new := jsonb_populate_record(v_old, v_changes);

  IF v_entry_id IS NOT NULL THEN
    SELECT * INTO v_entry FROM public.waiting_list_entries
    WHERE id = v_entry_id AND org_id = p_org_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'waiting_list_entry_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_entry.status NOT IN ('new', 'open') THEN
      RAISE EXCEPTION 'waiting_list_entry_not_open' USING ERRCODE = '22023';
    END IF;
    v_profile_id := v_entry.client_profile_id;
    -- A suspended client of an entry becomes active from today, on every later date.
    v_returns := NOT COALESCE((
      SELECT cst.is_active FROM public.client_status_today AS cst
      WHERE cst.org_id = p_org_id AND cst.client_profile_id = v_profile_id
    ), true);
  END IF;

  -- The future lessons the change touches ---------------------------------------------------
  IF p_template_id IS NOT NULL THEN
    v_ends := v_old.is_active AND NOT v_new.is_active;
    v_moves := v_old.is_active AND v_new.is_active AND (
      v_new.day_of_week IS DISTINCT FROM v_old.day_of_week
      OR v_new.time_of_day IS DISTINCT FROM v_old.time_of_day
      OR v_new.instructor_employee_id IS DISTINCT FROM v_old.instructor_employee_id
      OR v_new.service_id IS DISTINCT FROM v_old.service_id
    );

    -- The clients who join now; one of them may have no student row yet.
    IF v_new.is_active THEN
      SELECT COALESCE(array_agg(DISTINCT joining.id), ARRAY[]::uuid[]) INTO v_join_profiles
      FROM (
        SELECT s.client_profile_id AS id FROM public.students AS s
        WHERE s.org_id = p_org_id AND s.id = ANY(v_add)
        UNION ALL
        SELECT v_profile_id WHERE cardinality(v_add) = 0 AND p_enrollment IS NOT NULL
      ) AS joining
      WHERE joining.id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.lesson_template_participants AS ltp
          JOIN public.students AS s ON s.id = ltp.student_id AND s.org_id = p_org_id
          WHERE ltp.org_id = p_org_id AND ltp.template_id = p_template_id AND s.client_profile_id = joining.id
            AND ltp.valid_until IS NULL
        );
    END IF;

    IF v_ends OR v_moves OR cardinality(v_remove) > 0 OR cardinality(v_join_profiles) > 0
      OR (v_old.is_active AND v_new.valid_until IS DISTINCT FROM v_old.valid_until AND v_new.valid_until IS NOT NULL) THEN
      SELECT COALESCE(array_agg(future.id), ARRAY[]::uuid[]),
        COALESCE(array_agg(future.id) FILTER (
          WHERE v_ends OR (
            v_new.valid_until IS DISTINCT FROM v_old.valid_until AND future.occurrence > v_new.valid_until
          )
        ), ARRAY[]::uuid[])
      INTO v_lesson_ids, v_ended_ids
      FROM (
        SELECT li.id, COALESCE(li.template_occurrence_date, (li.datetime_start AT TIME ZONE v_zone)::date) AS occurrence
        FROM public.lesson_instances AS li
        WHERE li.org_id = p_org_id
          AND li.template_id = p_template_id
          AND li.status = 'scheduled'
          AND li.datetime_start > now()
        ORDER BY li.id
        FOR UPDATE
      ) AS future;
      PERFORM 1 FROM public.lesson_participants
      WHERE org_id = p_org_id AND lesson_instance_id = ANY(v_lesson_ids)
      ORDER BY id
      FOR UPDATE;

      WITH participants AS (
        SELECT lp.id, lp.lesson_instance_id, lp.student_id,
          lp.participant_status = 'scheduled'
            AND NOT EXISTS (SELECT 1 FROM public.form_submissions AS fs WHERE fs.org_id = p_org_id AND fs.lesson_participant_id = lp.id)
            AND NOT EXISTS (SELECT 1 FROM public.insurance_submissions AS sub WHERE sub.org_id = p_org_id AND sub.lesson_participant_id = lp.id)
            AS open
        FROM public.lesson_participants AS lp
        WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = ANY(v_lesson_ids)
      ),
      leaving AS (
        SELECT p.* FROM participants AS p
        WHERE p.lesson_instance_id = ANY(v_ended_ids) OR p.student_id = ANY(v_remove)
      ),
      -- in_place: still where the template, or its exception for the date, put the lesson. A lesson that
      -- somebody moved or changed on its own stays as it is.
      placed AS (
        SELECT li.id, li.applied_override_id IS NULL AS plain,
          NOT EXISTS (SELECT 1 FROM participants AS p WHERE p.lesson_instance_id = li.id AND NOT p.open) AS open,
          li.instructor_employee_id = COALESCE(o.new_instructor_employee_id, v_old.instructor_employee_id)
            AND li.service_id = COALESCE(o.new_service_id, v_old.service_id)
            AND li.datetime_start AT TIME ZONE v_zone
              = occurrence.day - EXTRACT(dow FROM occurrence.day)::integer
                + (array_position(v_days, v_old.day_of_week) - 1) + COALESCE(o.new_time_of_day, v_old.time_of_day)
            AS in_place,
          -- A client who joins, is not in the lesson yet and is active on its date.
          EXISTS (
            SELECT 1 FROM unnest(v_join_profiles) AS joining(id)
            WHERE NOT EXISTS (
              SELECT 1 FROM public.lesson_participants AS lp
              WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = li.id AND lp.client_profile_id = joining.id
            )
            AND (
              (v_returns AND joining.id = v_profile_id)
              OR COALESCE((
                SELECT h.settings_value #>> '{}' FROM public.client_settings_history AS h
                WHERE h.org_id = p_org_id AND h.client_profile_id = joining.id AND h.setting_key = 'status'
                  AND h.effective_date <= (li.datetime_start AT TIME ZONE v_zone)::date
                ORDER BY h.effective_date DESC LIMIT 1
              ), 'active') = 'active'
            )
          ) AS joins
        FROM public.lesson_instances AS li
        LEFT JOIN public.lesson_template_overrides AS o ON o.org_id = p_org_id AND o.id = li.applied_override_id
        CROSS JOIN LATERAL (
          SELECT COALESCE(li.template_occurrence_date, (li.datetime_start AT TIME ZONE v_zone)::date) AS day
        ) AS occurrence
        WHERE li.org_id = p_org_id
          AND li.id = ANY(v_lesson_ids)
          AND NOT li.id = ANY(v_ended_ids)
          AND occurrence.day >= v_new.valid_from
      )
      SELECT
        COALESCE((SELECT array_agg(l.id) FROM leaving AS l WHERE l.open), ARRAY[]::uuid[]),
        COALESCE((
          SELECT array_agg(DISTINCT touched.id) FROM (
            SELECT l.lesson_instance_id AS id FROM leaving AS l WHERE l.open
            UNION ALL
            SELECT e.id FROM unnest(v_ended_ids) AS e(id)
            WHERE NOT EXISTS (SELECT 1 FROM participants AS p WHERE p.lesson_instance_id = e.id)
          ) AS touched
        ), ARRAY[]::uuid[]),
        COALESCE((SELECT array_agg(i.id) FROM placed AS i WHERE v_moves AND i.plain AND i.in_place AND i.open), ARRAY[]::uuid[]),
        COALESCE((SELECT array_agg(i.id) FROM placed AS i WHERE i.joins AND i.in_place AND i.open), ARRAY[]::uuid[]),
        (
          SELECT count(DISTINCT kept.id) FROM (
            SELECT l.lesson_instance_id AS id FROM leaving AS l WHERE NOT l.open
            UNION ALL
            SELECT i.id FROM placed AS i WHERE v_moves AND i.plain AND i.in_place AND NOT i.open
            UNION ALL
            SELECT i.id FROM placed AS i WHERE i.joins AND NOT (i.in_place AND i.open)
          ) AS kept
        )
      INTO v_leave_ids, v_leave_lessons, v_move_ids, v_join_lessons, v_kept;

      SELECT count(DISTINCT touched.id) INTO v_affected FROM unnest(v_leave_lessons || v_move_ids || v_join_lessons) AS touched(id);
      IF v_affected > 0 AND p_future_lessons IS NULL THEN
        RETURN jsonb_build_object(
          'choice_required', true, 'affected_lesson_count', v_affected, 'kept_lesson_count', v_kept
        );
      END IF;
    END IF;
  END IF;

  -- The student of the entry or the client --------------------------------------------------
  IF cardinality(v_add) = 0 AND p_enrollment IS NOT NULL THEN
    IF v_entry.student_id IS NOT NULL THEN
      v_add := ARRAY[v_entry.student_id];
    ELSE
      v_ensured := public.ensure_student_for_client_profile(p_org_id, v_profile_id);
      v_add := ARRAY[(v_ensured #>> '{student,id}')::uuid];
    END IF;
  END IF;
  IF (SELECT count(*) FROM public.students AS s WHERE s.org_id = p_org_id AND s.id = ANY(v_add))
    <> (SELECT count(DISTINCT id) FROM unnest(v_add) AS wanted(id)) THEN
    RAISE EXCEPTION 'invalid_student_id' USING ERRCODE = '22023';
  END IF;

  -- The template and its students -----------------------------------------------------------
  IF p_template_id IS NULL THEN
    INSERT INTO public.lesson_templates (
      org_id, student_id, instructor_employee_id, service_id, day_of_week, time_of_day,
      duration_minutes, valid_from, valid_until, is_active
    )
    VALUES (
      p_org_id, NULL, v_new.instructor_employee_id, v_new.service_id, v_new.day_of_week, v_new.time_of_day,
      v_new.duration_minutes, v_new.valid_from, v_new.valid_until, true
    )
    RETURNING * INTO v_new;
  ELSE
    -- updated_at also when only the students changed: a generation planned before does not write the
    -- old list. The old single-student column must not bring back a student who left.
    UPDATE public.lesson_templates
    SET instructor_employee_id = v_new.instructor_employee_id,
        service_id = v_new.service_id,
        day_of_week = v_new.day_of_week,
        time_of_day = v_new.time_of_day,
        duration_minutes = v_new.duration_minutes,
        valid_from = v_new.valid_from,
        valid_until = v_new.valid_until,
        is_active = v_new.is_active,
        student_id = CASE WHEN student_id = ANY(v_remove) THEN NULL ELSE student_id END,
        updated_at = clock_timestamp()
    WHERE id = p_template_id AND org_id = p_org_id;
    DELETE FROM public.lesson_template_participants
    WHERE org_id = p_org_id AND template_id = p_template_id AND student_id = ANY(v_remove);
  END IF;

  -- The waiting-list entry, before its student joins: a client who returns enters only the lessons of
  -- the templates they already had.
  IF v_entry.id IS NOT NULL THEN
    IF v_returns THEN
      PERFORM public.set_client_profile_status(
        p_org_id, v_profile_id, 'active', (now() AT TIME ZONE v_zone)::date, NULL,
        'הופעל משיבוץ מרשימת ההמתנה', p_actor_user_id
      );
      UPDATE public.client_profiles
      SET onboarding_status = CASE WHEN onboarding_status = 'pending_forms' THEN 'approved' ELSE onboarding_status END,
          metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            'reactivated_from_waiting_list_entry_id', v_entry.id,
            'reactivated_from_template_id', v_new.id,
            'reactivated_at', now(),
            'reactivated_by_user_id', p_actor_user_id
          )
      WHERE id = v_profile_id AND org_id = p_org_id;
      v_reactivated := true;
    END IF;
    UPDATE public.waiting_list_entries
    SET status = 'matched',
        metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
          'matched_template_id', v_new.id, 'matched_at', now(), 'matched_by_user_id', p_actor_user_id
        )
    WHERE id = v_entry.id AND org_id = p_org_id;
  END IF;

  INSERT INTO public.lesson_template_participants (org_id, template_id, student_id)
  SELECT DISTINCT p_org_id, v_new.id, wanted.id FROM unnest(v_add) AS wanted(id)
  ON CONFLICT (template_id, student_id) DO UPDATE SET valid_until = NULL;

  -- The future lessons ----------------------------------------------------------------------
  IF p_future_lessons = 'apply' THEN
    DELETE FROM public.lesson_participants WHERE org_id = p_org_id AND id = ANY(v_leave_ids);
    GET DIAGNOSTICS v_removed = ROW_COUNT;
    DELETE FROM public.lesson_instances AS li
    WHERE li.org_id = p_org_id
      AND li.id = ANY(v_leave_lessons)
      AND NOT EXISTS (SELECT 1 FROM public.lesson_participants AS lp WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = li.id);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    FOR v_lesson IN
      SELECT li.id, li.duration_minutes, li.datetime_start,
        COALESCE(li.template_occurrence_date, (li.datetime_start AT TIME ZONE v_zone)::date) AS occurrence
      FROM public.lesson_instances AS li
      WHERE li.org_id = p_org_id AND li.id = ANY(v_move_ids)
      ORDER BY li.datetime_start, li.id
    LOOP
      v_date := v_lesson.occurrence - EXTRACT(dow FROM v_lesson.occurrence)::integer
        + (array_position(v_days, v_new.day_of_week) - 1);
      v_start := (v_date + v_new.time_of_day) AT TIME ZONE v_zone;
      -- An hour the clock repeats: its first occurrence, as localDateTimeToUtc.
      IF (v_start - interval '1 hour') AT TIME ZONE v_zone = v_date + v_new.time_of_day THEN
        v_start := v_start - interval '1 hour';
      END IF;
      -- The length is the service's, and a lesson keeps its own unless the service changes.
      v_minutes := CASE WHEN v_new.service_id <> v_old.service_id THEN v_new.duration_minutes ELSE v_lesson.duration_minutes END;
      v_end := v_start + make_interval(mins => v_minutes);

      IF v_start AT TIME ZONE v_zone <> v_date + v_new.time_of_day
        OR v_start <= now()
        OR v_date < v_new.valid_from
        OR v_date > COALESCE(v_new.valid_until, v_date)
        OR EXISTS (
          SELECT 1 FROM public.lesson_instances AS other
          WHERE other.org_id = p_org_id
            AND other.id <> v_lesson.id
            AND other.status <> 'cancelled'
            AND other.datetime_start > v_start - interval '1 day'
            AND other.datetime_start < v_end
            AND other.datetime_start + make_interval(mins => other.duration_minutes) > v_start
            AND (
              other.instructor_employee_id = v_new.instructor_employee_id
              OR EXISTS (
                SELECT 1
                FROM public.lesson_participants AS mine
                JOIN public.lesson_participants AS theirs
                  ON theirs.org_id = p_org_id
                 AND theirs.lesson_instance_id = other.id
                 AND theirs.client_profile_id = mine.client_profile_id
                 AND theirs.participant_status IN ('scheduled', 'attended')
                WHERE mine.org_id = p_org_id AND mine.lesson_instance_id = v_lesson.id
              )
            )
        ) THEN
        v_unmoved := v_unmoved || jsonb_build_object(
          'lesson_instance_id', v_lesson.id, 'datetime_start', v_lesson.datetime_start
        );
      ELSE
        UPDATE public.lesson_instances
        SET datetime_start = v_start,
            duration_minutes = v_minutes,
            instructor_employee_id = v_new.instructor_employee_id,
            service_id = v_new.service_id,
            updated_by = p_actor_user_id
        WHERE id = v_lesson.id AND org_id = p_org_id;
        v_moved := v_moved + 1;

        -- The new day can be on the other side of the day a student leaves, is suspended or returns.
        SELECT COALESCE(array_agg(statuses.client_profile_id) FILTER (WHERE statuses.now_away), ARRAY[]::uuid[]),
          v_back || COALESCE(jsonb_agg(jsonb_build_object('lesson_instance_id', v_lesson.id, 'student_id', statuses.student_id))
            FILTER (WHERE statuses.was_away AND NOT statuses.now_away AND statuses.has_place), '[]'::jsonb)
        INTO v_away, v_back
        FROM (
          SELECT s.id AS student_id, s.client_profile_id,
            COALESCE((
              SELECT h.settings_value #>> '{}' FROM public.client_settings_history AS h
              WHERE h.org_id = p_org_id AND h.client_profile_id = s.client_profile_id AND h.setting_key = 'status'
                AND h.effective_date <= v_date
              ORDER BY h.effective_date DESC LIMIT 1
            ), 'active') = 'inactive' AS now_away,
            COALESCE((
              SELECT h.settings_value #>> '{}' FROM public.client_settings_history AS h
              WHERE h.org_id = p_org_id AND h.client_profile_id = s.client_profile_id AND h.setting_key = 'status'
                AND h.effective_date <= (v_lesson.datetime_start AT TIME ZONE v_zone)::date
              ORDER BY h.effective_date DESC LIMIT 1
            ), 'active') = 'inactive' AS was_away,
            EXISTS (
              SELECT 1 FROM public.lesson_template_participants AS ltp
              WHERE ltp.org_id = p_org_id AND ltp.template_id = v_new.id AND ltp.student_id = s.id
                AND (ltp.valid_until IS NULL OR ltp.valid_until >= v_date)
                AND NOT s.id = ANY(v_add)
            ) AS has_place
          FROM public.students AS s
          WHERE s.org_id = p_org_id AND (
            s.id IN (SELECT ltp.student_id FROM public.lesson_template_participants AS ltp WHERE ltp.org_id = p_org_id AND ltp.template_id = v_new.id)
            OR s.client_profile_id IN (SELECT lp.client_profile_id FROM public.lesson_participants AS lp WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = v_lesson.id)
          )
        ) AS statuses;
        DELETE FROM public.lesson_participants AS lp
        WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = v_lesson.id AND lp.client_profile_id = ANY(v_away);
        GET DIAGNOSTICS v_count = ROW_COUNT;
        IF v_count > 0 THEN
          v_removed := v_removed + v_count;
          v_emptied := v_emptied || v_lesson.id;
        END IF;
      END IF;
    END LOOP;

    -- After the moves, one lesson at a time: each check sees who joined before it.
    FOR v_lesson IN
      SELECT li.id, li.datetime_start, li.duration_minutes, li.instructor_employee_id, li.service_id,
        s.id AS student_id, s.client_profile_id
      FROM public.lesson_instances AS li
      JOIN public.students AS s
        ON s.org_id = p_org_id AND (
          (s.id = ANY(v_add) AND s.client_profile_id = ANY(v_join_profiles) AND li.id = ANY(v_join_lessons))
          OR v_back @> jsonb_build_array(jsonb_build_object('lesson_instance_id', li.id, 'student_id', s.id))
        )
      WHERE li.org_id = p_org_id AND li.id = ANY(v_join_lessons || v_move_ids)
      ORDER BY li.datetime_start, li.id, s.id
    LOOP
      SELECT NULLIF(isc.max_students, 0) INTO v_max
      FROM public.instructor_service_capabilities AS isc
      WHERE isc.org_id = p_org_id
        AND isc.employee_id = v_lesson.instructor_employee_id
        AND isc.service_id = v_lesson.service_id
      LIMIT 1;

      v_reason := CASE
        WHEN EXISTS (
          SELECT 1 FROM public.lesson_participants AS lp
          WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = v_lesson.id AND lp.client_profile_id = v_lesson.client_profile_id
        ) THEN 'already_participant'
        WHEN v_unmoved @> jsonb_build_array(jsonb_build_object('lesson_instance_id', v_lesson.id)) THEN 'lesson_not_moved'
        WHEN (
          SELECT h.settings_value #>> '{}' FROM public.client_settings_history AS h
          WHERE h.org_id = p_org_id AND h.client_profile_id = v_lesson.client_profile_id AND h.setting_key = 'status'
            AND h.effective_date <= (v_lesson.datetime_start AT TIME ZONE v_zone)::date
          ORDER BY h.effective_date DESC LIMIT 1
        ) = 'inactive' THEN 'client_suspended'
        WHEN EXISTS (
          SELECT 1
          FROM public.lesson_participants AS lp
          JOIN public.lesson_instances AS other ON other.id = lp.lesson_instance_id AND other.org_id = p_org_id
          WHERE lp.org_id = p_org_id
            AND lp.client_profile_id = v_lesson.client_profile_id
            AND lp.participant_status IN ('scheduled', 'attended')
            AND other.status <> 'cancelled'
            AND other.datetime_start < v_lesson.datetime_start + make_interval(mins => v_lesson.duration_minutes)
            AND other.datetime_start + make_interval(mins => other.duration_minutes) > v_lesson.datetime_start
        ) THEN 'student_overlap'
        WHEN (
          SELECT count(*) FROM public.lesson_participants AS lp
          WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = v_lesson.id AND lp.participant_status IN ('scheduled', 'attended')
        ) >= v_max THEN 'group_full'
      END;

      IF v_reason IS NULL THEN
        INSERT INTO public.lesson_participants
          (org_id, lesson_instance_id, client_profile_id, student_id, participant_status, metadata)
        VALUES
          (p_org_id, v_lesson.id, v_lesson.client_profile_id, v_lesson.student_id, 'scheduled',
            jsonb_build_object('added_by', 'template_change'));
        v_joined := v_joined + 1;
      ELSE
        v_not_joined := v_not_joined || jsonb_build_object(
          'lesson_instance_id', v_lesson.id, 'datetime_start', v_lesson.datetime_start,
          'student_id', v_lesson.student_id, 'reason', v_reason
        );
      END IF;
    END LOOP;

    DELETE FROM public.lesson_instances AS li
    WHERE li.org_id = p_org_id AND li.id = ANY(v_emptied)
      AND NOT EXISTS (SELECT 1 FROM public.lesson_participants AS lp WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = li.id);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_deleted := v_deleted + v_count;
    v_moved := v_moved - v_count;
  END IF;

  RETURN jsonb_build_object(
    'template_id', v_new.id,
    'client_profile_id', v_profile_id,
    'student_created', COALESCE((v_ensured ->> 'created')::boolean, false),
    'student_reactivated', v_reactivated,
    'future_lessons', jsonb_build_object(
      'choice', CASE WHEN v_affected > 0 THEN p_future_lessons END,
      'affected_lesson_count', v_affected,
      'kept_lesson_count', v_kept,
      'removed_participant_count', v_removed,
      'deleted_lesson_count', v_deleted,
      'moved_lesson_count', v_moved,
      'unmoved', v_unmoved,
      'joined_participant_count', v_joined,
      'not_joined', v_not_joined
    )
  );
END;
$function$;

-- =================================================================
-- Marking one participant's attendance, in one transaction (api/calendar-attendance)
-- =================================================================
-- Under a lock on the lesson: the participant's status, note, waiver and instructor-pay answer, the
-- lesson's own status from all its participants, and the attendance snapshot merged into the
-- lesson's metadata. Two people marking different participants of one lesson are both kept.
--   p_expected_version: the participant's version, or NULL.
--   p_waiver: 'set' (a waiver in place keeps its time, author and reason), 'clear' or 'keep'.
--   p_compensation: { decision, reason, decided_at, decided_by }, or NULL to keep what is stored.
--   p_notes: NULL keeps the note, '' removes it.
-- Returns { outcome, ... }: 'updated' with participant_before, participant_after and instance_after;
-- 'not_found'; 'version_conflict' with current_version; 'waiver_decision_required' when a new waiver
-- comes without the answer whether the instructor is paid (docs/product/payroll.md PD20);
-- 'submitted_to_fund' when a marked participant goes back to 'scheduled' while an active line sent
-- to a fund bills the lesson.
-- SECURITY INVOKER; the caller checked the role and the instructor's own lessons.
CREATE OR REPLACE FUNCTION public.mark_lesson_attendance(
  p_org_id uuid,
  p_instance_id uuid,
  p_participant_id uuid,
  p_participant_status text,
  p_expected_version integer,
  p_waiver text,
  p_waiver_reason text,
  p_compensation jsonb,
  p_notes text,
  p_snapshot jsonb,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_instance public.lesson_instances%ROWTYPE;
  v_before public.lesson_participants%ROWTYPE;
  v_after public.lesson_participants%ROWTYPE;
  v_metadata jsonb;
  v_restored boolean := p_participant_status = 'scheduled';
  v_new_waiver boolean;
  v_status text;
BEGIN
  SELECT * INTO v_instance
  FROM public.lesson_instances
  WHERE id = p_instance_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT * INTO v_before
  FROM public.lesson_participants
  WHERE id = p_participant_id AND lesson_instance_id = p_instance_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF p_expected_version IS NOT NULL AND COALESCE(v_before.version, 1) <> p_expected_version THEN
    RETURN jsonb_build_object('outcome', 'version_conflict', 'current_version', COALESCE(v_before.version, 1));
  END IF;

  v_new_waiver := p_waiver = 'set' AND v_before.charge_waived_at IS NULL;
  IF v_new_waiver AND COALESCE(p_compensation ->> 'decision', '') NOT IN ('compensated', 'not_compensated') THEN
    RETURN jsonb_build_object('outcome', 'waiver_decision_required');
  END IF;

  IF v_restored AND v_before.participant_status <> 'scheduled' AND EXISTS (
    SELECT 1 FROM public.insurance_submissions AS sub
    WHERE sub.org_id = p_org_id
      AND sub.lesson_participant_id = v_before.id
      AND sub.voided_at IS NULL
      AND sub.rejected_at IS NULL
  ) THEN
    RETURN jsonb_build_object('outcome', 'submitted_to_fund');
  END IF;

  v_metadata := COALESCE(v_before.metadata, '{}'::jsonb);
  IF p_notes IS NOT NULL THEN
    v_metadata := v_metadata || jsonb_build_object('notes', NULLIF(p_notes, ''));
  END IF;
  IF p_compensation IS NOT NULL THEN
    v_metadata := v_metadata
      || jsonb_build_object('workflow', jsonb_build_object('instructor_compensation', p_compensation));
  END IF;

  UPDATE public.lesson_participants
  SET participant_status = p_participant_status,
      attendance_confirmed_at = CASE WHEN v_restored THEN NULL ELSE now() END,
      attendance_confirmed_by = CASE WHEN v_restored THEN NULL ELSE p_actor_user_id END,
      reminder_sent = CASE WHEN v_restored THEN false ELSE reminder_sent END,
      reminder_seen = CASE WHEN v_restored THEN false ELSE reminder_seen END,
      charge_waived_at = CASE WHEN p_waiver = 'clear' THEN NULL WHEN v_new_waiver THEN now() ELSE charge_waived_at END,
      charge_waiver_reason = CASE WHEN p_waiver = 'clear' THEN NULL WHEN v_new_waiver THEN NULLIF(p_waiver_reason, '') ELSE charge_waiver_reason END,
      charge_waived_by = CASE WHEN p_waiver = 'clear' THEN NULL WHEN v_new_waiver THEN p_actor_user_id ELSE charge_waived_by END,
      metadata = v_metadata,
      updated_by = p_actor_user_id
  WHERE id = v_before.id
  RETURNING * INTO v_after;

  -- The same rule as deriveAggregateInstanceStatus in api/calendar-attendance (the preview).
  SELECT CASE
    WHEN bool_or(lp.participant_status = 'scheduled') THEN 'scheduled'
    WHEN bool_or(lp.participant_status = 'attended') THEN 'completed'
    ELSE 'cancelled'
  END
  INTO v_status
  FROM public.lesson_participants AS lp
  WHERE lp.lesson_instance_id = p_instance_id AND lp.org_id = p_org_id;

  UPDATE public.lesson_instances
  SET status = v_status,
      metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
        'attendance_resolution_snapshots',
        COALESCE(metadata -> 'attendance_resolution_snapshots', '{}'::jsonb)
          || jsonb_build_object(p_participant_id::text, p_snapshot)
      ),
      updated_by = p_actor_user_id
  WHERE id = v_instance.id
  RETURNING * INTO v_instance;

  RETURN jsonb_build_object(
    'outcome', 'updated',
    'participant_before', to_jsonb(v_before),
    'participant_after', to_jsonb(v_after),
    'instance_after', to_jsonb(v_instance)
  );
END;
$function$;

-- Adds a client to an existing lesson. The lock of create_lesson_with_participants and the lesson's own
-- row are held to the end, so of two people who take the last place one is refused. Refused also for a
-- lesson that is no longer planned, a client suspended on that day, one who is already in the lesson, and
-- another lesson of the client at that time that is not in p_acknowledged_instance_ids (seen on screen).
CREATE OR REPLACE FUNCTION public.add_lesson_participant(
  p_org_id uuid,
  p_instance_id uuid,
  p_client_profile_id uuid,
  p_student_id uuid,
  p_acknowledged_instance_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_lesson public.lesson_instances%ROWTYPE;
  v_capacity integer;
  v_count integer;
  v_rows jsonb;
  v_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('create_lesson:' || p_org_id::text, 0));

  SELECT * INTO v_lesson FROM public.lesson_instances
  WHERE id = p_instance_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  IF v_lesson.status <> 'scheduled' THEN
    RETURN jsonb_build_object('outcome', 'not_scheduled');
  END IF;

  -- A suspension locks the profile: it waits and then sees this participant.
  PERFORM 1 FROM public.client_profiles WHERE org_id = p_org_id AND id = p_client_profile_id FOR SHARE;
  SELECT jsonb_agg(jsonb_build_object('client_profile_id', c.id, 'name', concat_ws(' ', c.first_name, c.last_name)))
  INTO v_rows
  FROM public.client_profiles AS c
  WHERE c.org_id = p_org_id
    AND c.id = p_client_profile_id
    AND (
      SELECT h.settings_value #>> '{}'
      FROM public.client_settings_history AS h
      WHERE h.org_id = p_org_id
        AND h.client_profile_id = c.id
        AND h.setting_key = 'status'
        AND h.effective_date <= (v_lesson.datetime_start AT TIME ZONE 'Asia/Jerusalem')::date
      ORDER BY h.effective_date DESC
      LIMIT 1
    ) = 'inactive';
  IF v_rows IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'suspended', 'clients', v_rows);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.lesson_participants AS lp
    WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = p_instance_id AND lp.client_profile_id = p_client_profile_id
  ) THEN
    RETURN jsonb_build_object('outcome', 'already_in_lesson');
  END IF;

  -- Whoever cancelled or did not come leaves the place free.
  SELECT count(*) INTO v_count FROM public.lesson_participants AS lp
  WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = p_instance_id AND lp.participant_status IN ('scheduled', 'attended');
  SELECT cap.max_students INTO v_capacity FROM public.instructor_service_capabilities AS cap
  WHERE cap.org_id = p_org_id AND cap.employee_id = v_lesson.instructor_employee_id AND cap.service_id = v_lesson.service_id;
  IF v_capacity > 0 AND v_count >= v_capacity THEN
    RETURN jsonb_build_object('outcome', 'full', 'current_count', v_count, 'max_capacity', v_capacity);
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
    'type', 'client_profile_overlap', 'instance_id', li.id, 'datetime_start', li.datetime_start,
    'duration_minutes', li.duration_minutes, 'name', concat_ws(' ', c.first_name, c.last_name), 'client_profile_id', c.id
  ) ORDER BY li.datetime_start)
  INTO v_rows
  FROM public.lesson_participants AS lp
  JOIN public.lesson_instances AS li ON li.id = lp.lesson_instance_id AND li.org_id = p_org_id
  JOIN public.client_profiles AS c ON c.id = lp.client_profile_id AND c.org_id = p_org_id
  WHERE lp.org_id = p_org_id
    AND lp.client_profile_id = p_client_profile_id
    AND lp.participant_status IN ('scheduled', 'attended')
    AND li.id <> p_instance_id
    AND li.status <> 'cancelled'
    AND li.datetime_start > v_lesson.datetime_start - interval '1 day'
    AND li.datetime_start < v_lesson.datetime_start + make_interval(mins => v_lesson.duration_minutes)
    AND li.datetime_start + make_interval(mins => li.duration_minutes) > v_lesson.datetime_start
    AND NOT (li.id = ANY(COALESCE(p_acknowledged_instance_ids, ARRAY[]::uuid[])));
  IF v_rows IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'conflict', 'conflicts', v_rows);
  END IF;

  INSERT INTO public.lesson_participants (org_id, lesson_instance_id, client_profile_id, student_id, participant_status)
  VALUES (p_org_id, p_instance_id, p_client_profile_id, p_student_id, 'scheduled')
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('outcome', 'added', 'participant_id', v_id);
END;
$function$;

-- Takes a participant who was added by mistake out of a lesson. The row is deleted (history_log keeps
-- who and when), so nobody is charged, paid or reminded for it. Refused when the lesson has something
-- to say about them: a mark, a session report in force, or a line that was ever sent to a fund; and for
-- the only participant, because a lesson is cancelled, not emptied. A voided report stays in the
-- student's file: it lets go of the row and keeps the lesson in metadata.removed_lesson.
CREATE OR REPLACE FUNCTION public.remove_lesson_participant(
  p_org_id uuid,
  p_instance_id uuid,
  p_participant_id uuid,
  p_expected_version integer,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_lesson public.lesson_instances%ROWTYPE;
  v_participant public.lesson_participants%ROWTYPE;
  v_status text;
BEGIN
  -- The same lock order as mark_lesson_attendance.
  SELECT * INTO v_lesson FROM public.lesson_instances
  WHERE id = p_instance_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  SELECT * INTO v_participant FROM public.lesson_participants
  WHERE id = p_participant_id AND lesson_instance_id = p_instance_id AND org_id = p_org_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF p_expected_version IS NOT NULL AND COALESCE(v_participant.version, 1) <> p_expected_version THEN
    RETURN jsonb_build_object('outcome', 'version_conflict', 'current_version', COALESCE(v_participant.version, 1));
  END IF;
  IF v_participant.participant_status <> 'scheduled' THEN
    RETURN jsonb_build_object('outcome', 'participant_marked');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.form_submissions AS fs
    WHERE fs.org_id = p_org_id AND fs.lesson_participant_id = v_participant.id AND fs.voided_at IS NULL
  ) THEN
    RETURN jsonb_build_object('outcome', 'participant_has_report');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.insurance_submissions AS sub
    WHERE sub.org_id = p_org_id AND sub.lesson_participant_id = v_participant.id
  ) THEN
    RETURN jsonb_build_object('outcome', 'participant_sent_to_fund');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.lesson_participants AS lp
    WHERE lp.org_id = p_org_id AND lp.lesson_instance_id = p_instance_id AND lp.id <> v_participant.id
  ) THEN
    RETURN jsonb_build_object('outcome', 'last_participant');
  END IF;

  UPDATE public.form_submissions
  SET lesson_participant_id = NULL,
      metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
        'removed_lesson', jsonb_build_object('lesson_instance_id', v_lesson.id, 'datetime_start', v_lesson.datetime_start)
      )
  WHERE org_id = p_org_id AND lesson_participant_id = v_participant.id;

  DELETE FROM public.lesson_participants WHERE id = v_participant.id AND org_id = p_org_id;

  -- The same rule as mark_lesson_attendance: whoever is left decides the lesson's status.
  SELECT CASE
    WHEN bool_or(lp.participant_status = 'scheduled') THEN 'scheduled'
    WHEN bool_or(lp.participant_status = 'attended') THEN 'completed'
    ELSE 'cancelled'
  END
  INTO v_status
  FROM public.lesson_participants AS lp
  WHERE lp.lesson_instance_id = p_instance_id AND lp.org_id = p_org_id;

  UPDATE public.lesson_instances
  SET status = v_status,
      metadata = COALESCE(metadata, '{}'::jsonb) #- ARRAY['attendance_resolution_snapshots', p_participant_id::text],
      updated_by = p_actor_user_id
  WHERE id = v_lesson.id AND org_id = p_org_id;

  RETURN jsonb_build_object('outcome', 'removed', 'participant', to_jsonb(v_participant), 'lesson_status', v_status);
END;
$function$;

-- =================================================================
-- The live charge facts (stage 7 S5): everything api/_shared/billing-facts.js needs to compute
-- the charges of a client, or of the whole organisation, for a period, filtered here so the API
-- never sends a list of ids. The lessons in the period, plus every lesson of the same student and
-- service inside the dates of an HMO authorization that covers one of them (the slots are counted
-- over all of them), the authorizations, the lines already submitted to the fund, the personal
-- price versions of the clients involved, the clients' money events (all time), and the names the
-- wallet screens show (service, instructor, HMO and client; stage 7 S6). Read only.
-- It is plpgsql with force_custom_plan so every call is planned with its own arguments: planned
-- without them, "no client" and "no period" are guessed as selective, and a farm's whole year takes
-- over 30 seconds instead of two (scripts/measure-finance-load.js).
-- Nested loops are off because right after a large insert (an import, a generation) the statistics do
-- not know the new rows, and a plan made for a few rows then takes minutes
-- (tests/integration/billing-stale-statistics.test.js).
-- It returns json, not jsonb: the answer is only sent on, and building jsonb first doubles the time.
-- =================================================================

CREATE OR REPLACE FUNCTION public.billing_charge_facts(
  p_org_id uuid,
  p_client_profile_id uuid DEFAULT NULL,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_time_zone text DEFAULT 'Asia/Jerusalem'
)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
SET plan_cache_mode = force_custom_plan
SET enable_nestloop = off
AS $function$
BEGIN
  RETURN (
  WITH facts AS NOT MATERIALIZED (
    SELECT
      lp.id,
      lp.student_id,
      COALESCE(lp.client_profile_id, s.client_profile_id) AS client_profile_id,
      lp.participant_status,
      lp.charge_waived_at,
      lp.charge_waiver_reason,
      lp.agreed_price_agorot,
      li.id AS lesson_instance_id,
      li.instructor_employee_id,
      svc.name AS service_name,
      NULLIF(btrim(concat_ws(' ', emp.first_name, emp.last_name)), '') AS instructor_name,
      li.datetime_start,
      li.duration_minutes,
      li.status AS instance_status,
      li.service_id,
      (li.datetime_start AT TIME ZONE p_time_zone)::date AS lesson_date
    FROM public.lesson_participants AS lp
    JOIN public.lesson_instances AS li
      ON li.id = lp.lesson_instance_id
     AND li.org_id = p_org_id
    LEFT JOIN public.students AS s
      ON s.id = lp.student_id
     AND s.org_id = p_org_id
    LEFT JOIN public."Services" AS svc
      ON svc.id = li.service_id
     AND svc.org_id = p_org_id
    LEFT JOIN public."Employees" AS emp
      ON emp.id = li.instructor_employee_id
     AND emp.org_id = p_org_id
    WHERE lp.org_id = p_org_id
  ),
  in_period AS (
    SELECT f.*
    FROM facts AS f
    WHERE (p_client_profile_id IS NULL OR f.client_profile_id = p_client_profile_id)
      AND (p_from IS NULL OR f.lesson_date >= p_from)
      AND (p_to IS NULL OR f.lesson_date <= p_to)
  ),
  auths AS (
    SELECT a.*, t.default_post_coverage_policy AS track_post_coverage_policy, hp.name AS hmo_provider_name,
      COALESCE(hp.requires_authorization_reference, false) AS provider_requires_authorization_reference
    FROM public.hmo_authorizations AS a
    LEFT JOIN public.hmo_provider_tracks AS t
      ON t.id = a.provider_track_id
     AND t.org_id = p_org_id
    LEFT JOIN public.hmo_providers AS hp
      ON hp.id = a.provider_id
     AND hp.org_id = p_org_id
    WHERE a.org_id = p_org_id
      AND EXISTS (
        SELECT 1 FROM in_period AS ip
        WHERE ip.student_id = a.student_id AND ip.service_id = a.service_id
      )
  ),
  slot_rows AS (
    SELECT DISTINCT f.*
    FROM facts AS f
    JOIN auths AS a
      ON a.student_id = f.student_id
     AND a.service_id = f.service_id
     AND (a.valid_from IS NULL OR f.lesson_date >= a.valid_from)
     AND (a.expires_at IS NULL OR f.lesson_date <= a.expires_at)
  ),
  all_rows AS (
    SELECT ip.*, true AS in_period FROM in_period AS ip
    UNION ALL
    SELECT sr.*, false AS in_period
    FROM slot_rows AS sr
    WHERE NOT EXISTS (SELECT 1 FROM in_period AS ip WHERE ip.id = sr.id)
  )
  SELECT json_build_object(
    'participants', COALESCE((SELECT json_agg(to_json(r) ORDER BY r.datetime_start, r.id) FROM all_rows AS r), '[]'::json),
    'authorizations', COALESCE((SELECT json_agg(to_json(a) ORDER BY a.created_at, a.id) FROM auths AS a), '[]'::json),
    -- The lines submitted to the fund (insurance_submissions, not voided). An active one keeps its
    -- slot; a rejected one (rejected_at) frees it and charges the client by client_charge.
    'submissions', COALESCE((
      SELECT json_agg(json_build_object(
        'id', sub.id,
        'lesson_participant_id', sub.lesson_participant_id,
        'hmo_authorization_id', sub.hmo_authorization_id,
        'submitted_at', sub.submitted_at,
        'created_by', sub.created_by,
        'rejected_at', sub.rejected_at,
        'rejected_by', sub.rejected_by,
        'rejection_reason', sub.rejection_reason,
        'client_charge', sub.client_charge,
        'resolution', sub.resolution,
        'resolved_at', sub.resolved_at,
        'resolved_by', sub.resolved_by,
        'resolution_note', sub.resolution_note
      ) ORDER BY sub.submitted_at, sub.id)
      FROM public.insurance_submissions AS sub
      WHERE sub.org_id = p_org_id
        AND sub.voided_at IS NULL
        AND sub.hmo_authorization_id IN (SELECT a.id FROM auths AS a)
    ), '[]'::json),
    'client_prices', COALESCE((
      SELECT json_agg(json_build_object(
        'client_profile_id', h.client_profile_id,
        'setting_key', h.setting_key,
        'effective_date', h.effective_date,
        'settings_value', h.settings_value
      ))
      FROM public.client_settings_history AS h
      WHERE h.org_id = p_org_id
        AND h.setting_key = 'price'
        AND h.client_profile_id IN (SELECT r.client_profile_id FROM all_rows AS r)
    ), '[]'::json),
    -- The money that moved, for the wallet: every row on a client's accounts except the lesson
    -- charges and their reversals, which the live charges replace. Not limited to the period: the
    -- balance is over all time.
    'money_events', COALESCE((
      SELECT json_agg(json_build_object(
        'id', lt.id,
        'client_profile_id', COALESCE(la.client_profile_id, st.client_profile_id),
        'direction', lt.direction,
        'amount', lt.amount,
        'source_type', lt.source_type,
        'reverses_transaction_id', lt.reverses_transaction_id,
        'effective_at', lt.effective_at,
        'external_reference', lt.external_reference,
        'notes', lt.notes,
        'created_at', lt.created_at
      ) ORDER BY lt.effective_at, lt.created_at, lt.id)
      FROM public.ledger_transactions AS lt
      JOIN public.ledger_accounts AS la
        ON la.id = lt.ledger_account_id
       AND la.org_id = p_org_id
      LEFT JOIN public.students AS st
        ON st.id = la.student_id
       AND st.org_id = p_org_id
      WHERE lt.org_id = p_org_id
        AND la.account_type IN ('student', 'client_profile')
        AND (p_client_profile_id IS NULL OR COALESCE(la.client_profile_id, st.client_profile_id) = p_client_profile_id)
    ), '[]'::json),
    -- The names the wallet shows: the client asked for, or every client with a lesson in the period
    -- or a ledger account.
    'clients', COALESCE((
      SELECT json_agg(json_build_object(
        'id', cp.id,
        'first_name', cp.first_name,
        'middle_name', cp.middle_name,
        'last_name', cp.last_name,
        'identity_number', cp.identity_number,
        'student_id', (SELECT st2.id FROM public.students AS st2 WHERE st2.org_id = p_org_id AND st2.client_profile_id = cp.id ORDER BY st2.created_at LIMIT 1)
      ) ORDER BY cp.last_name, cp.first_name, cp.id)
      FROM public.client_profiles AS cp
      WHERE cp.org_id = p_org_id
        AND (
          (p_client_profile_id IS NOT NULL AND cp.id = p_client_profile_id)
          OR (p_client_profile_id IS NULL AND (
            cp.id IN (SELECT ip.client_profile_id FROM in_period AS ip)
            OR EXISTS (
              SELECT 1 FROM public.ledger_accounts AS la2
              LEFT JOIN public.students AS st3 ON st3.id = la2.student_id AND st3.org_id = p_org_id
              WHERE la2.org_id = p_org_id
                AND la2.account_type IN ('student', 'client_profile')
                AND COALESCE(la2.client_profile_id, st3.client_profile_id) = cp.id
            )
          ))
        )
    ), '[]'::json)
  )
  );
END;
$function$;

-- =================================================================
-- Marking HMO lines submitted (stage 7 S7, api/_shared/hmo-pipeline.js). The API checks first that
-- every line is ready (covered, nothing missing); this writes one active insurance_submissions row
-- per participant. A transaction-level lock per organisation serialises two marks that arrive
-- together, and a line already marked is skipped (the active-row unique index). Trusts p_org_id and
-- p_actor_user_id: server only.
-- =================================================================

CREATE OR REPLACE FUNCTION public.mark_insurance_submissions(
  p_org_id uuid,
  p_lines jsonb,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_inserted jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('insurance_submissions:' || p_org_id::text, 0));

  WITH requested AS (
    SELECT DISTINCT ON (x.lesson_participant_id) x.lesson_participant_id, x.hmo_authorization_id
    FROM jsonb_to_recordset(COALESCE(p_lines, '[]'::jsonb)) AS x(lesson_participant_id uuid, hmo_authorization_id uuid)
    WHERE x.lesson_participant_id IS NOT NULL AND x.hmo_authorization_id IS NOT NULL
  ),
  inserted AS (
    INSERT INTO public.insurance_submissions (org_id, lesson_participant_id, hmo_authorization_id, created_by)
    SELECT p_org_id, r.lesson_participant_id, r.hmo_authorization_id, p_actor_user_id
    FROM requested AS r
    JOIN public.lesson_participants AS lp ON lp.id = r.lesson_participant_id AND lp.org_id = p_org_id
    JOIN public.hmo_authorizations AS a ON a.id = r.hmo_authorization_id AND a.org_id = p_org_id
    ON CONFLICT (org_id, lesson_participant_id) WHERE voided_at IS NULL AND rejected_at IS NULL DO NOTHING
    RETURNING id, lesson_participant_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'lesson_participant_id', i.lesson_participant_id)), '[]'::jsonb)
  INTO v_inserted
  FROM inserted AS i;

  RETURN jsonb_build_object('inserted', v_inserted);
END;
$function$;

-- =================================================================
-- Submitting a rejected HMO line again (stage 7 S7, owner decisions 2026-12-16;
-- api/_shared/hmo-pipeline.js). The API checks first that the line can be submitted now and picks
-- the authorization (p_authorization_id): the fund's authorization that covers the lesson today
-- (active, or ended and still covering its dates), which may be a newer one than the rejected row's. Under the same per-organisation lock as
-- the marks, this checks that the rejected row is still open, that the participant has no active
-- row, that the authorization is not cancelled and is of the same fund, student and service, and that it has
-- a free slot, then writes the new active row and resolves the rejection as 'resubmitted' in one
-- transaction. Outcomes: 'resubmitted' (with submission_id), 'not_open', 'already_active',
-- 'authorization_inactive', 'quota_used'. Trusts p_org_id and p_actor_user_id: server only.
-- =================================================================

CREATE OR REPLACE FUNCTION public.resubmit_insurance_submission(
  p_org_id uuid,
  p_submission_id uuid,
  p_authorization_id uuid,
  p_actor_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_rejected public.insurance_submissions%ROWTYPE;
  v_slots integer;
  v_used integer;
  v_new_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('insurance_submissions:' || p_org_id::text, 0));

  SELECT * INTO v_rejected
  FROM public.insurance_submissions
  WHERE id = p_submission_id AND org_id = p_org_id
    AND voided_at IS NULL AND rejected_at IS NOT NULL AND resolution IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_open');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.insurance_submissions
    WHERE org_id = p_org_id AND lesson_participant_id = v_rejected.lesson_participant_id
      AND voided_at IS NULL AND rejected_at IS NULL
  ) THEN
    RETURN jsonb_build_object('outcome', 'already_active');
  END IF;

  SELECT target.authorized_lessons INTO v_slots
  FROM public.hmo_authorizations AS target
  JOIN public.hmo_authorizations AS original
    ON original.id = v_rejected.hmo_authorization_id AND original.org_id = p_org_id
  WHERE target.id = p_authorization_id AND target.org_id = p_org_id
    AND target.status IN ('active', 'completed', 'expired')
    AND target.provider_id = original.provider_id
    AND target.student_id = original.student_id
    AND target.service_id = original.service_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'authorization_inactive');
  END IF;
  SELECT count(*) INTO v_used
  FROM public.insurance_submissions
  WHERE org_id = p_org_id AND hmo_authorization_id = p_authorization_id
    AND voided_at IS NULL AND rejected_at IS NULL;
  IF COALESCE(v_slots, 0) <= v_used THEN
    RETURN jsonb_build_object('outcome', 'quota_used');
  END IF;

  INSERT INTO public.insurance_submissions (org_id, lesson_participant_id, hmo_authorization_id, created_by)
  VALUES (p_org_id, v_rejected.lesson_participant_id, p_authorization_id, p_actor_user_id)
  RETURNING id INTO v_new_id;

  UPDATE public.insurance_submissions
  SET resolution = 'resubmitted', resolved_at = now(), resolved_by = p_actor_user_id
  WHERE id = v_rejected.id;

  RETURN jsonb_build_object('outcome', 'resubmitted', 'submission_id', v_new_id);
END;
$function$;

-- =================================================================
-- Taking back a submission (api/_shared/hmo-pipeline.js). When it was the second submission of a line
-- that the fund rejected, the rejection is open again: the office can submit the line again or close it.
-- Both change together, under the same per-organisation lock as the marks. Returns the id of the
-- submission, or NULL when it is not active in the organisation. Trusts its arguments: server only.
-- =================================================================

CREATE OR REPLACE FUNCTION public.void_insurance_submission(
  p_org_id uuid,
  p_submission_id uuid,
  p_actor_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_participant uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('insurance_submissions:' || p_org_id::text, 0));

  UPDATE public.insurance_submissions
  SET voided_at = now(), voided_by = p_actor_user_id
  WHERE id = p_submission_id AND org_id = p_org_id AND voided_at IS NULL AND rejected_at IS NULL
  RETURNING lesson_participant_id INTO v_participant;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE public.insurance_submissions
  SET resolution = NULL, resolved_at = NULL, resolved_by = NULL
  WHERE resolution = 'resubmitted' AND id = (
    SELECT id FROM public.insurance_submissions
    WHERE org_id = p_org_id AND lesson_participant_id = v_participant AND voided_at IS NULL AND rejected_at IS NOT NULL
    ORDER BY submitted_at DESC, rejected_at DESC LIMIT 1
  );

  RETURN p_submission_id;
END;
$function$;

-- The HMO lines whose lesson date changed after their submission (stage 7 S7f; owner decision
-- 2026-12-22): a submitted line stays in the month it was submitted for, so the pipeline needs the
-- lesson's date at the moment of submission. Nothing is copied at submission: the date is derived
-- from history_log, from the participant's lesson then (the old value of its first lesson change
-- after the submission) and that lesson's start then (the old value of its first start change after
-- the submission; otherwise its start today, or the start it had when it was deleted). Returns only
-- the lines whose local date differs today, with p_from/p_to those whose date then or today is in
-- the range. Rejected lines are included: a rejection belongs to its submission's month.
CREATE OR REPLACE FUNCTION public.hmo_moved_submissions(
  p_org_id uuid,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_time_zone text DEFAULT 'Asia/Jerusalem'
)
RETURNS TABLE (
  submission_id uuid,
  lesson_participant_id uuid,
  submitted_lesson_id uuid,
  submitted_start timestamptz,
  current_lesson_id uuid,
  current_start timestamptz
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  WITH subs AS (
    SELECT s.id, s.lesson_participant_id, s.submitted_at, p.lesson_instance_id AS current_lesson_id, li.datetime_start AS current_start
    FROM public.insurance_submissions s
    JOIN public.lesson_participants p ON p.org_id = s.org_id AND p.id = s.lesson_participant_id
    JOIN public.lesson_instances li ON li.org_id = s.org_id AND li.id = p.lesson_instance_id
    WHERE s.org_id = p_org_id AND s.voided_at IS NULL
  ), at_submission AS (
    SELECT subs.*, COALESCE((
      SELECT NULLIF(h.old_values ->> 'lesson_instance_id', '')::uuid
      FROM public.history_log h
      WHERE h.org_id = p_org_id AND h.entity_table = 'lesson_participants' AND h.entity_id = subs.lesson_participant_id
        AND h.operation = 'update' AND 'lesson_instance_id' = ANY (h.changed_fields) AND h.changed_at > subs.submitted_at
      ORDER BY h.changed_at, h.id
      LIMIT 1
    ), subs.current_lesson_id) AS submitted_lesson_id
    FROM subs
  ), dated AS (
    SELECT a.*, COALESCE(
      (
        SELECT NULLIF(h.old_values ->> 'datetime_start', '')::timestamptz
        FROM public.history_log h
        WHERE h.org_id = p_org_id AND h.entity_table = 'lesson_instances' AND h.entity_id = a.submitted_lesson_id
          AND h.operation = 'update' AND 'datetime_start' = ANY (h.changed_fields) AND h.changed_at > a.submitted_at
        ORDER BY h.changed_at, h.id
        LIMIT 1
      ),
      (SELECT li.datetime_start FROM public.lesson_instances li WHERE li.org_id = p_org_id AND li.id = a.submitted_lesson_id),
      (
        SELECT NULLIF(h.old_values ->> 'datetime_start', '')::timestamptz
        FROM public.history_log h
        WHERE h.org_id = p_org_id AND h.entity_table = 'lesson_instances' AND h.entity_id = a.submitted_lesson_id
          AND h.operation = 'delete'
        ORDER BY h.changed_at DESC, h.id
        LIMIT 1
      )
    ) AS submitted_start
    FROM at_submission a
  )
  SELECT d.id, d.lesson_participant_id, d.submitted_lesson_id, d.submitted_start, d.current_lesson_id, d.current_start
  FROM dated d
  WHERE d.submitted_start IS NOT NULL
    AND (d.submitted_start AT TIME ZONE p_time_zone)::date <> (d.current_start AT TIME ZONE p_time_zone)::date
    AND (
      p_from IS NULL OR p_to IS NULL
      OR (d.submitted_start AT TIME ZONE p_time_zone)::date BETWEEN p_from AND p_to
      OR (d.current_start AT TIME ZONE p_time_zone)::date BETWEEN p_from AND p_to
    );
$function$;

-- =================================================================
-- Saving and cancelling a leave entry (owner decision 2026-12-22; api/employee-leave). One
-- transaction each: the entry, its leave days and their balance usage are written together, so a
-- failure in the middle leaves nothing half saved (before, an edit could leave an approved leave
-- with no days, and pay was silently wrong). The API checks first the employee, the dates and the
-- conflicts, and builds p_days (buildLeaveDayRows; empty unless the entry is approved). A save
-- inserts the entry when p_entry_id is NULL, otherwise updates it and rebuilds its days and usage.
-- A day with a balance delta gets one 'usage' balance event. Trust p_org_id and p_actor_user_id:
-- server only.
-- =================================================================

CREATE OR REPLACE FUNCTION public.save_employee_leave_entry(
  p_org_id uuid,
  p_entry_id uuid,
  p_entry jsonb,
  p_days jsonb,
  p_actor_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_entry_id uuid := p_entry_id;
  v_employee_id uuid := (p_entry ->> 'employee_id')::uuid;
BEGIN
  IF v_entry_id IS NULL THEN
    INSERT INTO public.employee_leave_entries (
      org_id, employee_id, leave_type, status, duration_mode, half_day_part, start_date, end_date,
      reason, notes, source_type, approved_by, created_by, updated_by, metadata
    )
    VALUES (
      p_org_id, v_employee_id, p_entry ->> 'leave_type', p_entry ->> 'status', p_entry ->> 'duration_mode',
      p_entry ->> 'half_day_part', (p_entry ->> 'start_date')::date, (p_entry ->> 'end_date')::date,
      p_entry ->> 'reason', p_entry ->> 'notes', p_entry ->> 'source_type', p_actor_user_id, p_actor_user_id,
      p_actor_user_id, COALESCE(p_entry -> 'metadata', '{}'::jsonb)
    )
    RETURNING id INTO v_entry_id;
  ELSE
    UPDATE public.employee_leave_entries
    SET employee_id = v_employee_id,
        leave_type = p_entry ->> 'leave_type',
        status = p_entry ->> 'status',
        duration_mode = p_entry ->> 'duration_mode',
        half_day_part = p_entry ->> 'half_day_part',
        start_date = (p_entry ->> 'start_date')::date,
        end_date = (p_entry ->> 'end_date')::date,
        reason = p_entry ->> 'reason',
        notes = p_entry ->> 'notes',
        source_type = p_entry ->> 'source_type',
        approved_by = p_actor_user_id,
        updated_by = p_actor_user_id,
        updated_at = now(),
        metadata = COALESCE(p_entry -> 'metadata', '{}'::jsonb)
    WHERE id = v_entry_id AND org_id = p_org_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'leave_entry_not_found' USING ERRCODE = 'P0002';
    END IF;
    DELETE FROM public.employee_leave_balance_events WHERE org_id = p_org_id AND leave_entry_id = v_entry_id;
    DELETE FROM public.employee_leave_days WHERE org_id = p_org_id AND leave_entry_id = v_entry_id;
  END IF;

  WITH days AS (
    INSERT INTO public.employee_leave_days (
      org_id, leave_entry_id, employee_id, leave_date, day_portion, leave_type, balance_days_delta, pay_fraction, metadata
    )
    SELECT p_org_id, v_entry_id, v_employee_id, d.leave_date, d.day_portion, d.leave_type,
      d.balance_days_delta, d.pay_fraction, d.metadata
    FROM jsonb_to_recordset(COALESCE(p_days, '[]'::jsonb)) AS d(
      leave_date date, day_portion text, leave_type text, balance_days_delta numeric, pay_fraction numeric, metadata jsonb
    )
    RETURNING id, leave_date, leave_type, balance_days_delta, pay_fraction, day_portion
  )
  INSERT INTO public.employee_leave_balance_events (
    org_id, employee_id, leave_entry_id, leave_day_id, event_type, leave_type, quantity_days, effective_date,
    notes, created_by, metadata
  )
  SELECT p_org_id, v_employee_id, v_entry_id, days.id, 'usage', days.leave_type, days.balance_days_delta,
    days.leave_date, p_entry ->> 'notes', p_actor_user_id,
    jsonb_build_object('pay_fraction', days.pay_fraction, 'day_portion', days.day_portion)
  FROM days
  WHERE days.balance_days_delta <> 0;

  RETURN v_entry_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_employee_leave_entry(
  p_org_id uuid,
  p_entry_id uuid,
  p_actor_user_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $function$
BEGIN
  UPDATE public.employee_leave_entries
  SET status = 'cancelled', updated_by = p_actor_user_id, updated_at = now()
  WHERE id = p_entry_id AND org_id = p_org_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'leave_entry_not_found' USING ERRCODE = 'P0002';
  END IF;
  DELETE FROM public.employee_leave_balance_events WHERE org_id = p_org_id AND leave_entry_id = p_entry_id;
  DELETE FROM public.employee_leave_days WHERE org_id = p_org_id AND leave_entry_id = p_entry_id;
END;
$function$;

-- =================================================================
-- Students roster (api/students-list, the list GET)
-- =================================================================
-- Filters, sorts and pages the students of one organisation in a single query, so the API never
-- sends an org-wide id list in a request URL (Kong rejects a long URL with 414). It returns the
-- ordered page and the total; the API loads the full rows of that page.
--
-- Same rules as the JavaScript implementation it replaces:
--   - only students with a client profile; status filters the client's status today
--     (client_status_today: 'active' default, 'inactive', 'all');
--   - tag: the profile's tags contain p_tag_id;
--   - search: p_search_primary (the first term, lower case) in any of first, middle and last name,
--     identity number, phone or email; with several terms, every term in the joined text. An
--     anonymized profile's identity number, phone and email never match (they are hidden in every
--     response), even when an old value is still stored;
--   - instructor: the student is on an active template of that instructor, directly or as a
--     participant of a group template;
--   - primary schedule: the earliest day (Sunday first), then time, over the student's active
--     templates, direct and as a participant; a day that is not recognised sorts last;
--   - sort 'schedule': day, time, then full name; a student with no template comes last.
--     Sort 'name': full name. Names compare with the Hebrew ICU collation; equal names by the
--     student's created_at, then id (the old list kept the database's row order, in practice the
--     insertion order);
--   - p_day: the primary day; p_limit NULL returns every row.
-- SECURITY INVOKER: called by the API's service_role (which bypasses RLS); for any other role RLS
-- applies. Execute privileges: the "Function execute privileges" section at the end of this script.
DROP FUNCTION IF EXISTS public.list_students_roster(uuid, text, uuid, text, text[], uuid, text, text, integer, integer);
CREATE OR REPLACE FUNCTION public.list_students_roster(
  p_org_id uuid,
  p_status text DEFAULT 'active',
  p_tag_id uuid DEFAULT NULL,
  p_search_primary text DEFAULT NULL,
  p_search_terms text[] DEFAULT NULL,
  p_instructor_employee_id uuid DEFAULT NULL,
  p_day text DEFAULT NULL,
  p_sort text DEFAULT 'schedule',
  p_limit integer DEFAULT NULL,
  p_offset integer DEFAULT 0,
  p_only_student_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  WITH template_links AS (
    SELECT lt.id AS template_id, lt.student_id, 0 AS source_rank,
      lt.instructor_employee_id, lt.service_id, lt.day_of_week, lt.time_of_day
    FROM public.lesson_templates AS lt
    WHERE lt.org_id = p_org_id
      AND lt.is_active
      AND lt.student_id IS NOT NULL
    UNION ALL
    SELECT lt.id, ltp.student_id, 1,
      lt.instructor_employee_id, lt.service_id, lt.day_of_week, lt.time_of_day
    FROM public.lesson_template_participants AS ltp
    JOIN public.lesson_templates AS lt
      ON lt.id = ltp.template_id
     AND lt.org_id = p_org_id
     AND lt.is_active
    WHERE ltp.org_id = p_org_id
      AND (ltp.valid_until IS NULL OR ltp.valid_until >= (now() AT TIME ZONE 'Asia/Jerusalem')::date)
  ),
  links AS (
    SELECT DISTINCT ON (l.template_id, l.student_id) l.*
    FROM template_links AS l
    ORDER BY l.template_id, l.student_id, l.source_rank
  ),
  day_text AS (
    SELECT l.*, lower(btrim(l.day_of_week)) AS t,
      substring(lower(btrim(l.day_of_week)) FROM '^[+-]?[0-9]+')::numeric AS n
    FROM links AS l
  ),
  normalized AS (
    SELECT d.template_id, d.student_id, d.source_rank, d.instructor_employee_id, d.service_id,
      d.time_of_day, token.day_token,
      CASE token.day_token
        WHEN 'sunday' THEN 1 WHEN 'monday' THEN 2 WHEN 'tuesday' THEN 3 WHEN 'wednesday' THEN 4
        WHEN 'thursday' THEN 5 WHEN 'friday' THEN 6 WHEN 'saturday' THEN 7
      END AS day_sort,
      (extract(hour FROM d.time_of_day)::int * 60 + extract(minute FROM d.time_of_day)::int) AS minutes
    FROM day_text AS d
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN d.t IN ('sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday') THEN d.t
        WHEN d.n IN (0, 1, 2, 3, 4, 5, 6) THEN
          (ARRAY['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])[d.n::int + 1]
        WHEN d.n = 7 THEN 'saturday'
        WHEN d.t IN ('sun', 'ראשון', 'יום ראשון') THEN 'sunday'
        WHEN d.t IN ('mon', 'שני', 'יום שני') THEN 'monday'
        WHEN d.t IN ('tue', 'שלישי', 'יום שלישי') THEN 'tuesday'
        WHEN d.t IN ('wed', 'רביעי', 'יום רביעי') THEN 'wednesday'
        WHEN d.t IN ('thu', 'חמישי', 'יום חמישי') THEN 'thursday'
        WHEN d.t IN ('fri', 'שישי', 'יום שישי') THEN 'friday'
        WHEN d.t IN ('sat', 'שבת', 'יום שבת') THEN 'saturday'
      END AS day_token
    ) AS token
  ),
  primary_schedule AS (
    SELECT DISTINCT ON (n.student_id)
      n.student_id, n.day_token, n.day_sort, n.minutes, n.time_of_day,
      n.instructor_employee_id, n.service_id
    FROM normalized AS n
    ORDER BY n.student_id, n.day_sort NULLS LAST, n.minutes, n.source_rank, n.template_id
  ),
  schedule_summary AS (
    SELECT n.student_id,
      count(*)::int AS active_template_count,
      jsonb_agg(
        jsonb_build_object(
          'instructor_employee_id', n.instructor_employee_id,
          'service_id', n.service_id,
          'day_of_week', n.day_token,
          'time_of_day', n.time_of_day
        )
        ORDER BY n.source_rank, n.template_id
      ) AS templates
    FROM normalized AS n
    GROUP BY n.student_id
  ),
  filtered AS (
    SELECT s.id AS student_id, s.client_profile_id, s.created_at,
      concat_ws(' ',
        nullif(regexp_replace(cp.first_name, '^\s+|\s+$', '', 'g'), ''),
        nullif(regexp_replace(cp.middle_name, '^\s+|\s+$', '', 'g'), ''),
        nullif(regexp_replace(cp.last_name, '^\s+|\s+$', '', 'g'), '')
      ) AS name_key,
      ps.day_token, ps.day_sort, ps.minutes, ps.time_of_day,
      ps.instructor_employee_id, ps.service_id,
      COALESCE(ss.active_template_count, 0) AS active_template_count,
      COALESCE(ss.templates, '[]'::jsonb) AS templates
    FROM public.students AS s
    JOIN public.client_profiles AS cp
      ON cp.id = s.client_profile_id
     AND cp.org_id = p_org_id
    JOIN public.client_status_today AS cst ON cst.client_profile_id = cp.id
    LEFT JOIN primary_schedule AS ps ON ps.student_id = s.id
    LEFT JOIN schedule_summary AS ss ON ss.student_id = s.id
    WHERE s.org_id = p_org_id
      AND (p_only_student_ids IS NULL OR s.id = ANY(p_only_student_ids))
      AND CASE COALESCE(p_status, 'active')
        WHEN 'all' THEN true
        WHEN 'inactive' THEN cst.is_active = false
        ELSE cst.is_active = true
      END
      AND (p_tag_id IS NULL OR cp.tags @> ARRAY[p_tag_id])
      AND (
        COALESCE(p_search_primary, '') = ''
        OR strpos(lower(COALESCE(cp.first_name, '')), p_search_primary) > 0
        OR strpos(lower(COALESCE(cp.middle_name, '')), p_search_primary) > 0
        OR strpos(lower(COALESCE(cp.last_name, '')), p_search_primary) > 0
        OR (
          cp.privacy_status IS DISTINCT FROM 'anonymized'
          AND (
            strpos(lower(COALESCE(cp.identity_number, '')), p_search_primary) > 0
            OR strpos(lower(COALESCE(cp.phone, '')), p_search_primary) > 0
            OR strpos(lower(COALESCE(cp.email, '')), p_search_primary) > 0
          )
        )
      )
      AND (
        COALESCE(cardinality(p_search_terms), 0) = 0
        OR NOT EXISTS (
          SELECT 1
          FROM unnest(p_search_terms) AS term
          WHERE strpos(
            lower(concat_ws(' ',
              nullif(cp.first_name, ''),
              nullif(cp.middle_name, ''),
              nullif(cp.last_name, ''),
              CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.identity_number, '') END,
              CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.phone, '') END,
              CASE WHEN cp.privacy_status = 'anonymized' THEN NULL ELSE nullif(cp.email, '') END
            )),
            term
          ) = 0
        )
      )
      AND (
        p_instructor_employee_id IS NULL
        OR EXISTS (
          SELECT 1 FROM links AS l
          WHERE l.student_id = s.id
            AND l.instructor_employee_id = p_instructor_employee_id
        )
      )
      AND (p_day IS NULL OR ps.day_token = p_day)
  ),
  ordered AS (
    SELECT f.*,
      row_number() OVER (
        ORDER BY
          CASE WHEN p_sort = 'name' THEN 0 ELSE COALESCE(f.day_sort, 2147483647) END,
          CASE WHEN p_sort = 'name' THEN 0 ELSE COALESCE(f.minutes, 2147483647) END,
          f.name_key COLLATE "he-x-icu",
          f.created_at,
          f.student_id
      ) AS position
    FROM filtered AS f
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM ordered),
    'rows', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'student_id', o.student_id,
          'client_profile_id', o.client_profile_id,
          'default_day_of_week', o.day_token,
          'default_session_time', o.time_of_day,
          'instructor_employee_id', o.instructor_employee_id,
          'service_id', o.service_id,
          'active_template_count', o.active_template_count,
          'templates', o.templates
        )
        ORDER BY o.position
      )
      FROM ordered AS o
      WHERE o.position > GREATEST(COALESCE(p_offset, 0), 0)
        AND (p_limit IS NULL OR o.position <= GREATEST(COALESCE(p_offset, 0), 0) + p_limit)
    ), '[]'::jsonb)
  );
$function$;

-- -----------------------------------------------------------------
-- claim_form_access: checks the code of a sent form and counts a wrong one (api/form-submissions).
-- p_match names the links, by the access number or by the submission; p_code_hash is the code's hash,
-- as in otp_challenges. The links are locked while they are checked, so requests that arrive together
-- are counted one by one. Every fifth wrong code locks the link for 15 minutes; the twentieth locks it
-- until its expiry, so only a new link opens the form. The caller has no org yet: the link names it.
-- SECURITY INVOKER. Execute privileges: the "Function execute privileges" section at the end.
-- -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_form_access(p_match jsonb, p_code_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_route_ids uuid[];
  v_access jsonb;
BEGIN
  IF COALESCE(p_match ->> 'access_identity_number', p_match ->> 'submission_id', '') = '' THEN
    RAISE EXCEPTION 'claim_form_access needs an access number or a submission';
  END IF;

  SELECT array_agg(held.id) INTO v_route_ids
  FROM (
    SELECT r.id
    FROM public.active_routing AS r
    WHERE r.category = 'form_submission' AND r.routing_info @> p_match AND r.expires_at > now()
    ORDER BY r.id
    FOR UPDATE
  ) AS held;

  IF v_route_ids IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;

  SELECT jsonb_build_object(
      'result', 'ok',
      'org_id', r.org_id,
      'submission_id', r.routing_info ->> 'submission_id',
      'challenge_id', c.id,
      'route_metadata', COALESCE(r.metadata, '{}'::jsonb)
    ) INTO v_access
  FROM public.active_routing AS r
  JOIN public.otp_challenges AS c
    ON c.org_id = r.org_id
    AND c.metadata ->> 'submission_id' = r.routing_info ->> 'submission_id'
    AND c.token_hash = p_code_hash
    AND c.status IN ('pending', 'verified')
    AND c.expires_at > now()
  WHERE r.id = ANY (v_route_ids) AND (r.locked_until IS NULL OR r.locked_until <= now())
  ORDER BY r.created_at DESC, r.id
  LIMIT 1;

  IF v_access IS NOT NULL THEN
    RETURN v_access;
  END IF;

  UPDATE public.active_routing AS r
  SET failed_attempts = r.failed_attempts + 1,
      locked_until = CASE
        WHEN r.failed_attempts + 1 >= 20 THEN r.expires_at
        WHEN (r.failed_attempts + 1) % 5 = 0 THEN now() + interval '15 minutes'
        ELSE NULL
      END,
      updated_at = now()
  WHERE r.id = ANY (v_route_ids) AND (r.locked_until IS NULL OR r.locked_until <= now());

  RETURN jsonb_build_object('result', CASE
    WHEN EXISTS (
      SELECT 1 FROM public.active_routing AS r
      WHERE r.id = ANY (v_route_ids) AND (r.locked_until IS NULL OR r.locked_until <= now())
    ) THEN 'invalid'
    ELSE 'locked'
  END);
END;
$function$;

-- -----------------------------------------------------------------
-- set_employee_active: enables or disables an employee together with the access of the linked account
-- (org_memberships.is_active), in one transaction (api/instructors). An owner's access is never
-- changed here, so an org always keeps someone who manages it; the result says so. That only an owner
-- closes or opens an admin's access is checked by the caller.
-- Returns 'not_found', 'no_account', 'owner_kept' (a disabled employee whose account keeps its
-- access), 'closed', 'opened' or 'unchanged'. Disabling fills end_date (the last day of work) with
-- today unless an earlier one is recorded, and enabling clears it: a monthly salary is paid up to it.
-- SECURITY INVOKER. Execute privileges: the "Function execute privileges" section at the end.
-- -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_employee_active(p_org_id uuid, p_employee_id uuid, p_is_active boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_user_id uuid;
  v_member record;
BEGIN
  IF p_is_active IS NULL THEN
    RAISE EXCEPTION 'set_employee_active needs true or false';
  END IF;

  UPDATE public."Employees" AS e
  SET is_active = p_is_active,
      end_date = CASE WHEN p_is_active THEN NULL
        ELSE LEAST(e.end_date, (now() AT TIME ZONE 'Asia/Jerusalem')::date) END
  WHERE e.org_id = p_org_id AND e.id = p_employee_id
  RETURNING e.user_id INTO v_user_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  SELECT m.id, m.role, m.is_active INTO v_member
  FROM public.org_memberships AS m
  WHERE m.org_id = p_org_id AND m.user_id = v_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'no_account';
  END IF;

  IF v_member.role = 'owner' THEN
    RETURN CASE WHEN v_member.is_active AND NOT p_is_active THEN 'owner_kept' ELSE 'unchanged' END;
  END IF;
  IF v_member.is_active = p_is_active THEN
    RETURN 'unchanged';
  END IF;

  UPDATE public.org_memberships AS m
  SET is_active = p_is_active, updated_at = now()
  WHERE m.id = v_member.id;
  RETURN CASE WHEN p_is_active THEN 'opened' ELSE 'closed' END;
END;
$function$;

-- -----------------------------------------------------------------
-- Retention: a client's record is deleted when its period ends (docs/product/privacy-retention-options.md)
-- -----------------------------------------------------------------
-- The last day a client's record is kept: 8 years after the end of the year of the last activity
-- (7 years and one more, which covers care, money and the tax year), or the client's 26th birthday,
-- whichever is later. Without a birth date the client counts as born on the day the record was
-- created, so a missing date never shortens the period. Activity is anything dated on the record;
-- the "active" status is not, since a one-time customer keeps it for ever. A weekly template that
-- still runs is activity today. NULL when there is no such client.
CREATE OR REPLACE FUNCTION public.client_delete_after(p_org_id uuid, p_client_profile_id uuid)
RETURNS date
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH client AS (
    SELECT cp.id, cp.created_at, cp.date_of_birth, cp.minor_records_until,
      ARRAY(SELECT s.id FROM public.students AS s WHERE s.org_id = p_org_id AND s.client_profile_id = cp.id) AS student_ids
    FROM public.client_profiles AS cp
    WHERE cp.org_id = p_org_id AND cp.id = p_client_profile_id
  ), activity AS (
    SELECT created_at AS at FROM client
    UNION ALL
    SELECT s.created_at FROM public.students AS s, client WHERE s.org_id = p_org_id AND s.id = ANY (client.student_ids)
    UNION ALL
    SELECT i.datetime_start
    FROM client
    JOIN public.lesson_participants AS p ON p.org_id = p_org_id AND p.client_profile_id = client.id
    JOIN public.lesson_instances AS i ON i.org_id = p_org_id AND i.id = p.lesson_instance_id
    UNION ALL
    SELECT GREATEST(t.effective_at, t.created_at)
    FROM public.ledger_transactions AS t, client
    WHERE t.org_id = p_org_id AND (t.client_profile_id = client.id OR t.student_id = ANY (client.student_ids))
    UNION ALL
    SELECT GREATEST(sub.submitted_at, sub.created_at, sub.rejected_at, sub.resolved_at)
    FROM client
    JOIN public.lesson_participants AS p ON p.org_id = p_org_id AND p.client_profile_id = client.id
    JOIN public.insurance_submissions AS sub ON sub.org_id = p_org_id AND sub.lesson_participant_id = p.id
    UNION ALL
    SELECT f.submitted_at FROM public.form_submissions AS f, client WHERE f.org_id = p_org_id AND f.client_profile_id = client.id
    UNION ALL
    SELECT d.uploaded_at FROM public."Documents" AS d, client
    WHERE d.org_id = p_org_id AND d.entity_id = ANY (client.student_ids || client.id)
    UNION ALL
    SELECT GREATEST(h.created_at, h.effective_date::timestamptz)
    FROM public.client_settings_history AS h, client WHERE h.org_id = p_org_id AND h.client_profile_id = client.id
    UNION ALL
    SELECT GREATEST(a.created_at, a.expires_at::timestamptz)
    FROM public.hmo_authorizations AS a, client WHERE a.org_id = p_org_id AND a.student_id = ANY (client.student_ids)
    UNION ALL
    SELECT w.created_at FROM public.waiting_list_entries AS w, client WHERE w.org_id = p_org_id AND w.client_profile_id = client.id
    UNION ALL
    SELECT CASE WHEN t.is_active AND COALESCE(t.valid_until, 'infinity'::date) >= (now() AT TIME ZONE 'Asia/Jerusalem')::date THEN now() ELSE t.created_at END
    FROM public.lesson_templates AS t, client
    WHERE t.org_id = p_org_id
      AND (t.student_id = ANY (client.student_ids) OR EXISTS (
        SELECT 1 FROM public.lesson_template_participants AS tp
        WHERE tp.org_id = p_org_id AND tp.template_id = t.id AND tp.student_id = ANY (client.student_ids)
          AND (tp.valid_until IS NULL OR tp.valid_until >= (now() AT TIME ZONE 'Asia/Jerusalem')::date)
      ))
  )
  SELECT GREATEST(
    make_date(EXTRACT(YEAR FROM (SELECT max(at) FROM activity) AT TIME ZONE 'Asia/Jerusalem')::integer + 8, 12, 31),
    COALESCE(
      (client.date_of_birth + interval '26 years')::date,
      client.minor_records_until,
      ((client.created_at AT TIME ZONE 'Asia/Jerusalem') + interval '26 years')::date
    )
  )
  FROM client;
$$;

-- The clients whose period ended, oldest first, without those under a legal hold. A client of an org
-- that was purged has no rows left. The first condition only spares the calculation for newer records.
CREATE OR REPLACE FUNCTION public.clients_past_retention(p_limit integer)
RETURNS TABLE (org_id uuid, client_profile_id uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT cp.org_id, cp.id
  FROM public.client_profiles AS cp
  WHERE cp.created_at < now() - interval '8 years'
    AND cp.legal_hold_at IS NULL
    AND public.client_delete_after(cp.org_id, cp.id) < (now() AT TIME ZONE 'Asia/Jerusalem')::date
  ORDER BY cp.created_at, cp.id
  LIMIT p_limit;
$$;

-- What a document of the client can belong to: the profile, the student, a form, or a guardian no
-- other client needs. delete_expired_client removes the same documents.
CREATE OR REPLACE FUNCTION public.client_document_owners(p_org_id uuid, p_client_profile_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH student AS (
    SELECT id FROM public.students WHERE org_id = p_org_id AND client_profile_id = p_client_profile_id
  ), form AS (
    SELECT f.id FROM public.form_submissions AS f
    WHERE f.org_id = p_org_id AND (
      f.client_profile_id = p_client_profile_id
      OR f.student_id IN (SELECT id FROM student)
      OR f.lesson_participant_id IN (
        SELECT p.id FROM public.lesson_participants AS p WHERE p.org_id = p_org_id AND p.client_profile_id = p_client_profile_id
      )
    )
  )
  SELECT ARRAY(
    SELECT p_client_profile_id
    UNION SELECT id FROM student
    UNION SELECT id FROM form
    UNION SELECT link.guardian_id FROM public.client_guardians AS link
      WHERE link.org_id = p_org_id AND link.client_profile_id = p_client_profile_id
        AND NOT EXISTS (
          SELECT 1 FROM public.client_guardians AS other
          WHERE other.org_id = p_org_id AND other.guardian_id = link.guardian_id AND other.client_profile_id <> p_client_profile_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.form_submissions AS f
          WHERE f.org_id = p_org_id AND f.submitted_by_guardian_id = link.guardian_id AND f.id NOT IN (SELECT id FROM form)
        )
  );
$$;

-- Deletes one client whose period ended, with everything that is only about them, in one
-- transaction: the profile, the student, lessons nobody else took part in, money, forms, document
-- rows, dated settings, the imported source rows, their history, and the guardians no other client
-- needs. A lesson or a template shared with others stays without this client. It checks the period
-- and the legal hold again, so nothing is deleted on an old answer. The files are deleted before it
-- (api/_shared/client-retention.js). audit_log gets the id and the counts.
CREATE OR REPLACE FUNCTION public.delete_expired_client(p_org_id uuid, p_client_profile_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_hold timestamptz;
  v_delete_after date;
  v_students uuid[];
  v_participants uuid[];
  v_submissions uuid[];
  v_guardians uuid[];
  v_lessons uuid[];
  v_templates uuid[];
  v_import_rows uuid[];
  v_candidates uuid[];
  v_ids uuid[];
  v_document_owners uuid[];
  v_counts jsonb;
BEGIN
  SELECT legal_hold_at INTO v_hold
  FROM public.client_profiles
  WHERE org_id = p_org_id AND id = p_client_profile_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'client_not_found');
  END IF;
  IF v_hold IS NOT NULL THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'legal_hold_active');
  END IF;
  v_delete_after := public.client_delete_after(p_org_id, p_client_profile_id);
  IF v_delete_after IS NULL OR v_delete_after >= (now() AT TIME ZONE 'Asia/Jerusalem')::date THEN
    RETURN jsonb_build_object('deleted', false, 'reason', 'period_not_over');
  END IF;

  PERFORM set_config('reinex.actor', 'system:client_retention', true);

  v_students := ARRAY(SELECT id FROM public.students WHERE org_id = p_org_id AND client_profile_id = p_client_profile_id);
  v_participants := ARRAY(
    SELECT id FROM public.lesson_participants
    WHERE org_id = p_org_id AND (client_profile_id = p_client_profile_id OR student_id = ANY (v_students))
  );
  v_submissions := ARRAY(
    SELECT id FROM public.form_submissions
    WHERE org_id = p_org_id AND (
      client_profile_id = p_client_profile_id OR student_id = ANY (v_students) OR lesson_participant_id = ANY (v_participants)
    )
  );
  v_lessons := ARRAY(
    SELECT DISTINCT p.lesson_instance_id FROM public.lesson_participants AS p
    WHERE p.org_id = p_org_id AND p.id = ANY (v_participants)
      AND NOT EXISTS (
        SELECT 1 FROM public.lesson_participants AS other
        WHERE other.org_id = p_org_id AND other.lesson_instance_id = p.lesson_instance_id AND other.id <> ALL (v_participants)
      )
  );
  v_guardians := ARRAY(
    SELECT link.guardian_id FROM public.client_guardians AS link
    WHERE link.org_id = p_org_id AND link.client_profile_id = p_client_profile_id
      AND NOT EXISTS (
        SELECT 1 FROM public.client_guardians AS other
        WHERE other.org_id = p_org_id AND other.guardian_id = link.guardian_id AND other.client_profile_id <> p_client_profile_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.form_submissions AS f
        WHERE f.org_id = p_org_id AND f.submitted_by_guardian_id = link.guardian_id AND f.id <> ALL (v_submissions)
      )
  );

  v_document_owners := public.client_document_owners(p_org_id, p_client_profile_id);

  DELETE FROM public.waiting_list_entries
  WHERE org_id = p_org_id AND (client_profile_id = p_client_profile_id OR student_id = ANY (v_students));
  UPDATE public.waiting_list_entries SET latest_submission_id = NULL
  WHERE org_id = p_org_id AND latest_submission_id = ANY (v_submissions);
  DELETE FROM public.otp_challenges
  WHERE org_id = p_org_id AND (client_profile_id = p_client_profile_id OR student_id = ANY (v_students));
  DELETE FROM public.insurance_submissions WHERE org_id = p_org_id AND lesson_participant_id = ANY (v_participants);
  DELETE FROM public.form_submissions WHERE org_id = p_org_id AND id = ANY (v_submissions);
  DELETE FROM public.ledger_transactions
  WHERE org_id = p_org_id AND (
    client_profile_id = p_client_profile_id OR student_id = ANY (v_students) OR lesson_participant_id = ANY (v_participants)
  );
  DELETE FROM public.ledger_accounts
  WHERE org_id = p_org_id AND (client_profile_id = p_client_profile_id OR student_id = ANY (v_students));
  DELETE FROM public.lesson_participants WHERE org_id = p_org_id AND id = ANY (v_participants);
  DELETE FROM public.lesson_instances WHERE org_id = p_org_id AND id = ANY (v_lessons);

  -- A template another student or a remaining lesson uses stays, without this student.
  DELETE FROM public.lesson_template_participants WHERE org_id = p_org_id AND student_id = ANY (v_students);
  v_templates := ARRAY(
    SELECT t.id FROM public.lesson_templates AS t
    WHERE t.org_id = p_org_id AND t.student_id = ANY (v_students)
      AND NOT EXISTS (SELECT 1 FROM public.lesson_template_participants AS tp WHERE tp.org_id = p_org_id AND tp.template_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM public.lesson_instances AS i WHERE i.org_id = p_org_id AND i.template_id = t.id)
  );
  DELETE FROM public.lesson_template_overrides WHERE org_id = p_org_id AND template_id = ANY (v_templates);
  DELETE FROM public.lesson_templates WHERE org_id = p_org_id AND id = ANY (v_templates);
  UPDATE public.lesson_templates SET student_id = NULL, notes_internal = NULL
  WHERE org_id = p_org_id AND student_id = ANY (v_students);

  DELETE FROM public.hmo_authorizations WHERE org_id = p_org_id AND student_id = ANY (v_students);
  DELETE FROM public."Documents"
  WHERE org_id = p_org_id AND entity_id = ANY (v_document_owners);

  v_candidates := ARRAY(
    SELECT candidate_id FROM public.import_commit_ledger
    WHERE org_id = p_org_id AND live_resource_id = ANY (v_students || v_guardians || v_participants || v_lessons || p_client_profile_id)
  );
  v_import_rows := ARRAY(
    SELECT DISTINCT row_id
    FROM public.import_candidates AS c, unnest(c.merged_from_row_ids || c.source_row_id) AS row_id
    WHERE c.org_id = p_org_id AND c.id = ANY (v_candidates) AND row_id IS NOT NULL
  );
  DELETE FROM public.import_commit_ledger WHERE org_id = p_org_id AND candidate_id = ANY (v_candidates);
  UPDATE public.import_candidates SET depends_on_candidate_id = NULL
  WHERE org_id = p_org_id AND depends_on_candidate_id = ANY (v_candidates) AND id <> ALL (v_candidates);
  DELETE FROM public.import_candidates WHERE org_id = p_org_id AND id = ANY (v_candidates);
  DELETE FROM public.import_rows AS r
  WHERE r.org_id = p_org_id AND r.id = ANY (v_import_rows)
    AND NOT EXISTS (
      SELECT 1 FROM public.import_candidates AS c
      WHERE c.org_id = p_org_id AND (c.source_row_id = r.id OR r.id = ANY (c.merged_from_row_ids))
    );

  DELETE FROM public.client_guardians WHERE org_id = p_org_id AND client_profile_id = p_client_profile_id;
  DELETE FROM public.guardians WHERE org_id = p_org_id AND id = ANY (v_guardians);
  DELETE FROM public.client_settings_history WHERE org_id = p_org_id AND client_profile_id = p_client_profile_id;
  DELETE FROM public.students WHERE org_id = p_org_id AND id = ANY (v_students);
  DELETE FROM public.client_profiles WHERE org_id = p_org_id AND id = p_client_profile_id;

  -- Last, since each delete above wrote the row it removed to history_log.
  v_ids := v_students || v_participants || v_submissions || v_lessons || v_templates || p_client_profile_id;
  PERFORM set_config('reinex.log_maintenance', 'on', true);
  DELETE FROM public.history_log
  WHERE org_id = p_org_id AND (entity_id = ANY (v_ids) OR related_ids && v_ids);
  PERFORM set_config('reinex.log_maintenance', 'off', true);

  v_counts := jsonb_build_object(
    'students', cardinality(v_students), 'lessons', cardinality(v_lessons), 'participations', cardinality(v_participants),
    'forms', cardinality(v_submissions), 'guardians', cardinality(v_guardians)
  );
  INSERT INTO public.audit_log (org_id, actor_role, event_type, action_category, retention_category, resource_type, resource_id, details)
  VALUES (p_org_id, 'system', 'client.retention_deleted', 'data_retention', 'critical', 'client_profile', p_client_profile_id::text,
    v_counts || jsonb_build_object('kept_until', v_delete_after));
  RETURN v_counts || jsonb_build_object('deleted', true);
END;
$$;

-- Deletes the log of sent emails after 24 months. The nightly job (api/backup) calls it.
CREATE OR REPLACE FUNCTION public.purge_expired_email_log()
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.email_log WHERE sent_at < now() - interval '24 months';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- =================================================================
-- Browser role access
-- =================================================================
-- The browser reads and writes data only through the API, which works with the service role. The roles a
-- browser request can have (anon, authenticated) and app_user hold no privilege on the tables, views,
-- sequences and functions of this schema, except the lists in database/table-privileges.js (below) and
-- database/function-privileges.js (the next section). RLS stays enabled on every table with no policy, so
-- a privilege granted by mistake still shows no row. This section comes after every CREATE statement: it
-- reads the catalog, so a new table or function is covered without naming it here.
DO $$
DECLARE
  r record;
BEGIN
  -- app_user holds nothing, so a membership this role may not revoke (another role granted it) gives nothing.
  FOR r IN
    SELECT member.rolname AS name
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname = 'app_user' AND member.rolname IN ('anon', 'authenticated')
      AND m.grantor = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    EXECUTE format('REVOKE app_user FROM %I', r.name);
  END LOOP;

  FOR r IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND NOT (tablename = 'profiles' AND policyname = 'profiles_select')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;

  FOR r IN
    SELECT c.oid::regclass AS name, c.relkind
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM PUBLIC, anon, authenticated, app_user',
      CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.name);
    EXECUTE format('GRANT ALL ON %s %s TO service_role',
      CASE WHEN r.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, r.name);
  END LOOP;

  FOR r IN
    SELECT p.oid::regprocedure AS name
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC, anon, authenticated, app_user', r.name);
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO service_role', r.name);
  END LOOP;
END $$;

GRANT SELECT ON TABLE public.profiles TO authenticated;

-- =================================================================
-- Function execute privileges (SECURITY DEFINER)
-- =================================================================
-- Keep this section last. Each SECURITY DEFINER function (it runs as its owner and bypasses RLS) is
-- revoked here from every role by name and granted only to the roles that call it.
-- The roles and the reason for each are in database/function-privileges.js; npm run lint:sql
-- (SQL019) checks this section against it. A new SECURITY DEFINER function gets an entry there
-- and its lines here.
REVOKE ALL ON FUNCTION public.ensure_my_profile_exists(text, text, text, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.ensure_my_profile_exists(text, text, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.create_organization(text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.create_organization(text) TO authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_audit_log() FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.purge_expired_audit_log() TO service_role;
REVOKE ALL ON FUNCTION public.delete_expired_client(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.delete_expired_client(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.bind_impersonation_session(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.bind_impersonation_session(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.end_impersonation_session(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.end_impersonation_session(uuid, text, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.expire_impersonation_sessions() FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.expire_impersonation_sessions() TO service_role;
REVOKE ALL ON FUNCTION public.purge_org_rows(text, text, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.purge_org_rows(text, text, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.get_public_base_tables() FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.get_public_base_tables() TO service_role;
REVOKE ALL ON FUNCTION public.list_pending_session_reports(uuid, uuid, integer, integer) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.list_pending_session_reports(uuid, uuid, integer, integer) TO service_role;
REVOKE ALL ON FUNCTION public.schema_introspection_v1() FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.schema_introspection_v1() TO service_role;
REVOKE ALL ON FUNCTION public.list_students_roster(uuid, text, uuid, text, text[], uuid, text, text, integer, integer, uuid[]) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.list_students_roster(uuid, text, uuid, text, text[], uuid, text, text, integer, integer, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.set_client_profile_status(uuid, uuid, text, date, date, text, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.set_client_profile_status(uuid, uuid, text, date, date, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.leave_client_from_date(uuid, uuid, date, text, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.leave_client_from_date(uuid, uuid, date, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.client_status_in_versions(jsonb, date) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.client_status_in_versions(jsonb, date) TO service_role;
REVOKE ALL ON FUNCTION public.ensure_student_for_client_profile(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.ensure_student_for_client_profile(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.set_client_primary_guardian(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.set_client_primary_guardian(uuid, uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.create_student(uuid, jsonb, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.create_student(uuid, jsonb, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_students(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.create_students(uuid, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.update_student(uuid, uuid, jsonb, timestamptz, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.update_student(uuid, uuid, jsonb, timestamptz, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.list_client_profiles(uuid, text, boolean, text[], integer, integer) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.list_client_profiles(uuid, text, boolean, text[], integer, integer) TO service_role;
REVOKE ALL ON FUNCTION public.list_documented_unconfirmed_reports(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.list_documented_unconfirmed_reports(uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.change_student_tags(uuid, text, text, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.change_student_tags(uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.billing_charge_facts(uuid, uuid, date, date, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.billing_charge_facts(uuid, uuid, date, date, text) TO service_role;
REVOKE ALL ON FUNCTION public.mark_insurance_submissions(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.mark_insurance_submissions(uuid, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.resubmit_insurance_submission(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.resubmit_insurance_submission(uuid, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.void_insurance_submission(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.void_insurance_submission(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.hmo_moved_submissions(uuid, date, date, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.hmo_moved_submissions(uuid, date, date, text) TO service_role;
REVOKE ALL ON FUNCTION public.save_employee_leave_entry(uuid, uuid, jsonb, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.save_employee_leave_entry(uuid, uuid, jsonb, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.cancel_employee_leave_entry(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.cancel_employee_leave_entry(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_lesson_with_participants(uuid, jsonb, jsonb, text, uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.create_lesson_with_participants(uuid, jsonb, jsonb, text, uuid[], uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_generated_lessons(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.create_generated_lessons(uuid, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.save_lesson_template(uuid, uuid, jsonb, uuid[], uuid[], jsonb, text, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.save_lesson_template(uuid, uuid, jsonb, uuid[], uuid[], jsonb, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.mark_lesson_attendance(uuid, uuid, uuid, text, integer, text, text, jsonb, text, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.mark_lesson_attendance(uuid, uuid, uuid, text, integer, text, text, jsonb, text, jsonb, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.seal_client_pii(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.seal_client_pii(uuid, uuid, uuid, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.claim_form_access(jsonb, text) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.claim_form_access(jsonb, text) TO service_role;
REVOKE ALL ON FUNCTION public.add_lesson_participant(uuid, uuid, uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.add_lesson_participant(uuid, uuid, uuid, uuid, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION public.remove_lesson_participant(uuid, uuid, uuid, integer, uuid) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.remove_lesson_participant(uuid, uuid, uuid, integer, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.set_employee_active(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role, app_user;
GRANT EXECUTE ON FUNCTION public.set_employee_active(uuid, uuid, boolean) TO service_role;
`;
