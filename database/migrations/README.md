# Migrations

[`database/setup-sql.js`](../setup-sql.js) is the snapshot of the schema as it should be. It only creates and
replaces; it never drops a table or a column and holds no one-time data fixes.

A change that an existing database needs once (dropping a table or a column, moving data,
replacing a constraint) is a numbered file here. Each file:

- can be run again right after it ran. It is not run again after later files: what they changed may be
  what it expects to find;
- runs in one transaction: `BEGIN;` first and `COMMIT;` last, nothing outside them;
- records itself in `public.schema_migrations`;
- reports with `RAISE NOTICE 'NNNN: ...'` only counts, never a name, an id or a value from a row: the
  runner prints these lines, and the logs of the workflow are public;
- has its name in `EXPECTED_MIGRATIONS` ([`api/_shared/schema-version.js`](../../api/_shared/schema-version.js)),
  which the readiness check compares with the database.

A new file takes the number after the highest one, also when lower numbers are free: a file below one that
was already applied is refused.

## Running them

[`scripts/migrate.js`](../../scripts/migrate.js), with the connection string in `MIGRATION_DATABASE_URL`:

- **Existing database:** `node scripts/migrate.js` shows what is applied and what is pending;
  `node scripts/migrate.js --apply` runs the pending files in order, and then the snapshot.
- **New database:** `node scripts/migrate.js --baseline` builds it from the snapshot and records every file
  as applied without running it. **Why:** the files describe the way from an older schema, and some of them
  fail on a schema that never had what they remove.
- **0030 only:** `node scripts/migrate.js --ahead 0030`, before the files that come before it.

It runs one file per transaction, stops at the first failure, and refuses a second run at the same time, an
applied file whose content changed, and an applied version it does not know. The production database gets it
in a release, after an approval and a backup, or by hand from the "Database migrations" workflow: [`docs/runbooks/go-live.md`](../../docs/runbooks/go-live.md).

**Removing a column or a table takes two releases.** The first one stops using it, the next one removes it.
**Why:** in a release the migrations run before the deploy, so for a few minutes the old version works on the new
database. For the same reason a new required column needs a default.

The checksum of the snapshot that ran last is kept in the comment of `public.schema_migrations`, so a release knows
when there is nothing to do.

A file that was already applied to a database is not edited; the runner compares its checksum. An exception
is a correction that changes nothing where the file already ran, such as the start of `0002`: it adds
`RateHistory.pay_basis` when an older schema does not have it yet.

`npm run test:migrations` builds older schemas with data in them in a separate local database, runs every
file and the snapshot, and compares the result with a new database. A new file is included by itself. Run it
after a change here or in the snapshot.

The comments of `0001`–`0005` name `src/lib/setup-sql.js`, the earlier place of `database/setup-sql.js`.

## Files

- `0001_live_pay_remove_stored_copies.sql` - stored pay copies removed; pay is computed live.
- `0002_remove_legacy_rate_columns.sql` - every rate lives only in `RateHistory`.
- `0003_dated_settings.sql` - the settings that affect instructor pay (`instructor_earnings_policy`,
  `leave_pay_policy`) move from `Settings` to `SettingsHistory` as a first version from 2000-01-01;
  pay decisions the system stored by itself on attended participants and on whole-lesson
  cancellations are cleared so the policy in force on the lesson's date decides.
- `0004_leave_entitlement_default.sql` - `Employees.annual_leave_days` loses its default of 12 and
  becomes the manual yearly leave number (null = the organisation's `leave_entitlement_policy`);
  existing 12s (the old default) become null, once.
- `0005_employee_leave_pay_method_dated.sql` - `Employees.leave_pay_method` becomes a dated setting:
  `SettingsHistory` gets `employee_id` (all-zero = the organisation) with a new unique index, each
  employee's current method becomes a first version from 2000-01-01, and the column is dropped.
- `0006_function_execute_privileges.sql` - drops three unused `SECURITY DEFINER` functions
  (`schema_run_selects_v1`, `schema_execute_statements_v1`, `get_my_org_ids`) without `CASCADE`;
  revokes each of the other 12 from `PUBLIC`, `anon`, `authenticated`, `service_role` and
  `app_user` and grants only the roles listed in [`database/function-privileges.js`](../function-privileges.js)
  (the snapshot ends with the same statements); then checks the effective privileges of each role
  and raises, rolling back, if anything differs from the list.
- `0007_settings_history_foreign_keys.sql` - a `SettingsHistory` version of the whole organisation
  gets `employee_id` NULL instead of the all-zero id, the unique index becomes `NULLS NOT DISTINCT`,
  and `employee_id` references `Employees` and `created_by` references `auth.users` (`ON DELETE SET
  NULL`). Stops, rolling back, if a version names an employee that does not exist; an author that
  no longer exists becomes NULL.
- `0008_client_status_dated.sql` - the client status becomes dated: a new `client_settings_history`
  table (key `status`, value "active" or "inactive" from an effective date; no row means active).
  Every profile that is inactive in `client_profiles.is_active` gets an opening "inactive" row from
  2000-01-01, and then the column and its index are dropped. Run it before `setup-sql.js`, which
  adds the `client_status_today` view and the `set_client_profile_status` function.
- `0009_billing_policies_dated.sql` - the student billing policies (`billing_consumption_policy`,
  `hmo_non_attendance_billing_policy`) move from `Settings` to `SettingsHistory` as a first version
  from 2000-01-01, as `0003` did for the pay settings. Run it before `setup-sql.js`, whose lesson
  functions then read the version in force on the lesson's date.
- `0010_dated_prices.sql` - the lesson prices become dated. Creates `service_price_history` (a
  version per service and effective date, in agorot) from `"Services".default_customer_charge_amount`,
  and moves `students.special_rate` into `client_settings_history` under the key `price`
  (`{"amount": <agorot>}`); both as a first version from 2000-01-01, then drops the two columns. It
  stops if a student with a special rate has no client profile. Run it before `setup-sql.js`.
- `0011_copay_only_policy.sql` - the HMO non-attendance billing policy value `hmo_coverage` becomes
  `copay_only` in every stored version (a no-show of a covered student pays only the copay, and
  nothing is claimed from the fund).
- `0012_participant_charge_waiver.sql` - the waiver ("ביטול גבייה") becomes the columns
  `charge_waived_at`, `charge_waiver_reason` and `charge_waived_by` on `lesson_participants`; each
  participant's latest row in `grace_cancellation_requests` is copied into them, and that table is
  dropped (both skipped when the table does not exist).
- `0013_hmo_track_price_history.sql` - the HMO track amounts move into `hmo_track_price_history`
  (a version from 2000-01-01 with today's amounts) and the track columns are dropped. An
  authorization amount equal to its track's becomes empty, so it follows the track from now on; one
  that differs stays its own.
- `0014_insurance_submissions.sql` - the HMO pipeline's `insurance_submissions` (one active row per
  submitted participant; a mistaken mark is voided) receives every submitted claim batch item, the
  latest per participant; `ledger_transactions.service_month` (first day of the month) is filled for
  HMO payments recorded against a batch; `hmo_providers.requires_authorization_reference` is added.
  The batch tables stay until their code is removed.
- `0015_remove_claim_batches.sql` - the claim batches are removed: submitted batch items that 0014 did
  not carry over become `insurance_submissions` (an active one is never replaced); the `claim_batch`
  locks are deleted and the lock tables accept only `manual_compliance_lock`; corrections blocked by a
  paid claim and their `blocked_by_paid_claim` column, and the claim dashboard tasks, are deleted;
  `hmo_invoice_batch_items`, `hmo_invoice_batches` and `claim_batches` are dropped. Run it before
  `setup-sql.js`, which re-creates the lesson RPCs without the `claim_batch` checks.
- `0016_hmo_rejections.sql` - a partly paid HMO month: `insurance_submissions` keeps a fund's
  rejection on the row (`rejected_at`, `rejected_by`, `rejection_reason`, the client's charge
  `client_charge`, and how it ended: `resolution` 'resubmitted' or 'closed', with who, when and a
  note); the active-row unique index also excludes rejected rows; `hmo_month_closures` holds a fund's
  month closed with a gap. Run it before `setup-sql.js`, which adds the closures' active index, RLS,
  grants and the RPC `resubmit_insurance_submission`.
- `0017_history_log.sql` - `money_change_history` becomes `history_log`, the general entity history:
  `source_table`/`source_id` become `entity_table`/`entity_id`; the three typed foreign keys become
  `related_ids` (filled from each row's own values); `changed_by_system` and `request_id` are added,
  and "who changed" becomes mandatory (`changed_by` or `changed_by_system`, exactly one; rows that
  recorded no user get 'unrecorded'). The old triggers and `record_money_change` are dropped. Run it
  before `setup-sql.js`, which creates `record_history` and the triggers, now also on `lesson_instances`.
- `0018_history_scope_and_log_protection.sql` - drops `lesson_templates.supersedes_template_id` (never
  written or read; a template's earlier states are now in `history_log`) and gives `audit_log` rows
  with a shorter expiry `created_at + 24 months`. Run it before `setup-sql.js`, which adds the history
  triggers on templates, session reports, the pay facts and `insurance_submissions`, makes `audit_log`
  and `history_log` append-only (`protect_log_rows`), and adds `purge_expired_audit_log()`.
- `0019_hmo_authorization_start_date.sql` - an HMO authorization without a start date gets the local day
  it was created on, and `hmo_authorizations.valid_from` becomes NOT NULL: without one, every earlier
  lesson of the student in the service took its slots.
- `0020_remove_legacy_billing.sql` - stage 7 S8, what the live billing engine replaced: the `lesson_charge`
  ledger rows and their reversals are deleted (money events stay); `direction` and `effective_at` become
  required and the old ledger columns (`commitment_id`, `transaction_type`, `usage_type`, `source_ref`,
  `posted_at`, `posted_at_migrated`) are dropped; `commitments`, `instance_locks`, `participant_locks`,
  `calendar_instance_corrections` and `dashboard_tasks` are dropped with the lock triggers; the lessons lose
  `is_closed`/`closed_*` and `metadata.workflow_state`, the participants `price_charged`, `pricing_breakdown`,
  `commitment_id` and `metadata.workflow.student_billing`/`hmo_claim`; the finance RPCs that wrote commitments
  and lesson charges and `get_student_remaining_balance` are dropped (it fails if one is still there), and
  `client_profiles.is_active` where 0008 left it. Run it before `setup-sql.js`, which adds the ledger owner
  trigger and the history trigger of `lesson_participants` without `commitment_id`.
- `0021_org_feature_registry.sql` - `invitation_expiry_seconds` is removed from `permission_registry` and from
  every org's permissions (no code read it), and the registry texts of `can_use_custom_logo_on_exports` no
  longer name the old product.
- `0022_remove_legacy_report_reupload.sql` - `can_reupload_legacy_reports` is removed from
  `permission_registry` and from every org's permissions, with the dead `students-legacy-import`
  endpoint that read it.
- `0023_template_occurrence_date.sql` - `template_occurrence_date` on `lesson_instances` and `instructor_breaks`: the
  date a template put the row on, unique per template. Existing lessons get the date they were created on (from
  `history_log`). When a template has several lessons on one date, one gets it and the others keep `NULL`: nothing
  is deleted, and the notice at the end counts them. List them with `SELECT id, org_id, template_id, datetime_start
  FROM lesson_instances WHERE template_id IS NOT NULL AND template_occurrence_date IS NULL`. The notice also counts
  pairs of overlapping active templates, which `setup-sql.js` now refuses in new writes. Run it before
  `setup-sql.js`, which adds `create_generated_lessons` and `save_lesson_template`; the API calls both. It also removes the unread
  `student_billing` and `hmo_claim` keys that a bulk lesson update wrote to participants after 0020.
- `0025_money_once_and_authorization_overlap.sql` - an exclusion constraint (extension `btree_gist`): a student
  has one active HMO authorization per service on every date; unique indexes so a pay correction and a manual
  leave balance change are saved once per form key, and a ledger row is reversed once. It stops with a message
  when existing rows break one of these rules. An ended authorization with no past end date ends on the last
  lesson it covered, so it covers nothing more (one that has not started becomes `cancelled`). It drops `billing_charge_facts`, whose return type changed to
  json: run `setup-sql.js` right after it, or the billing screens fail.
- `0024_lesson_creation_and_waiver_pay.sql` - `lesson_instances.idempotency_key` with a unique index per org, so a
  repeated create request gets the lesson the first one saved; and, once, waived absences that hold the answer
  `compensated` become `not_compensated`, because until then a waived absence paid nothing whatever it held. Run
  it before `setup-sql.js`, which adds `create_lesson_with_participants` and `mark_lesson_attendance`; the API
  calls both.
- `0026_student_create_request.sql` - `students.create_request_id` with a unique index: the id the "add student"
  form keeps while it is open, so a repeated request finds the student the first one created. Run it before
  `setup-sql.js`, which adds `create_student` and the other functions that read it.
- `0027_client_legal_hold.sql` - `client_profiles.legal_hold_at`: while it is set, the client's details are not
  sealed and the org is not purged. Run it before `setup-sql.js`, which adds the RPC `seal_client_pii`.
- `0030_browser_access_through_api.sql` - the browser roles (`anon`, `authenticated`, `app_user`) lose every
  privilege in `public` except the lists in [`database/table-privileges.js`](../table-privileges.js) and
  [`database/function-privileges.js`](../function-privileges.js), new objects start closed, and the tenant
  policies and `get_active_org_id()` are dropped. It reads the catalog, so it may also run on its own before
  the files above it: then it closes the access and does not record itself, and it runs again in its place.
- `0031_form_code_and_employee_access.sql` - the code of a sent form is removed from `active_routing` (its hash
  stays in `otp_challenges`, so sent links keep working); `failed_attempts` and `locked_until` on the link; and a
  member linked only to a disabled employee loses the access, except an admin or an owner. Run it before
  `setup-sql.js`, which adds `claim_form_access` and `set_employee_active`; the API calls both.
- `0032_invitation_declined.sql` - `org_invitations.status` accepts `declined`.
- `0033_support_session_end.sql` - `impersonation_sessions.auth_session_id`, the sign-in the server opened for a
  support session. Run it before `setup-sql.js`, which adds the functions that end both together.
- `0034_participant_agreed_price.sql` - `lesson_participants.agreed_price_agorot`, the price typed for a one-time
  customer's lesson. It drops the old `create_lesson_with_participants`, which had a price parameter: run
  `setup-sql.js` right after it, or no lesson can be created.
- `0035_remove_unused_bulk_cancel.sql` - drops `cancel_selected_scheduled_participants_and_reconcile_instance`,
  which nothing calls.
- `0036_roster_only_students.sql` - `list_students_roster` takes `p_only_student_ids`, the students a signed-in
  instructor may see. It drops the old signature: run `setup-sql.js` right after it, or no student list opens.
- `0037_client_retention.sql` - `client_profiles.minor_records_until`, how long the record of a sealed minor is
  kept. Run it before `setup-sql.js`, which adds the functions that delete a client when the period ends.
- `0038_sealed_client_records.sql` - the table `sealed_client_records`, the encrypted copies of a sealed client's
  forms, document details and other records. Run it before `setup-sql.js`; the API seals and recovers with it.
- `0039_import_workspace_status.sql` - sets the status of import workspaces that already have imported rows. Run it
  before `setup-sql.js`, which adds the triggers that keep the status right.
- `0040_remove_setup_assistant.sql` - drops `setup_assistant_diagnostics` and `organizations.verified_at`. They
  belonged to a setup screen from the days when each customer had a database of their own.
- `0041_employee_end_date.sql` - `Employees.end_date`, the last day of work: a monthly salary is paid up to it.
  Run it before `setup-sql.js`, whose `set_employee_active` fills it.
- `0042_voided_session_reports.sql` - `form_submissions.voided_at` and `voided_by`; the index of one report per
  participant leaves voided reports out. Run it before `setup-sql.js`, whose report lists leave them out too.
- `0043_one_off_offers.sql` - `waiting_list_entries.seeks_regular_slot` and `accepts_one_off`, and the table
  `one_off_offer_contacts` (the calls made about a single free place).
- `0044_template_place_end.sql` - `lesson_template_participants.valid_until`, the last day a student has a place in
  a weekly template. Run it before `setup-sql.js`, whose `leave_client_from_date` fills it.
- `0045_client_safety_note.sql` - `client_profiles.safety_note`, what whoever gives the lesson must know about a
  client. Run it before `setup-sql.js`, whose student functions write it.
- `0046_void_submission_reopens_rejection.sql` - opens again the rejected fund lines whose second submission was
  taken back. `void_insurance_submission` in `setup-sql.js` does it from now on.
- `0047_one_off_days.sql` - `waiting_list_entries.one_off_days` and `one_off_times`, the days and hours for offers of
  single lessons when they differ from those of the regular place.
- `0048_employee_identity_number.sql` - `Employees.identity_number`, apart from the employee's number. Copies an
  identity number that was written as the number, and gives a number to a card that held an account id. Run it
  before `setup-sql.js`, whose `assign_employee_number` numbers new employees.
