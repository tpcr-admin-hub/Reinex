/* eslint-env node */
/**
 * The files of database/migrations/ this code expects to find applied; /api/health/ready compares them
 * with public.schema_migrations. The API is deployed without that folder, so the names are here:
 * a new migration adds its name (schema-version.test.js).
 */
export const EXPECTED_MIGRATIONS = Object.freeze([
  '0001_live_pay_remove_stored_copies',
  '0002_remove_legacy_rate_columns',
  '0003_dated_settings',
  '0004_leave_entitlement_default',
  '0005_employee_leave_pay_method_dated',
  '0006_function_execute_privileges',
  '0007_settings_history_foreign_keys',
  '0008_client_status_dated',
  '0009_billing_policies_dated',
  '0010_dated_prices',
  '0011_copay_only_policy',
  '0012_participant_charge_waiver',
  '0013_hmo_track_price_history',
  '0014_insurance_submissions',
  '0015_remove_claim_batches',
  '0016_hmo_rejections',
  '0017_history_log',
  '0018_history_scope_and_log_protection',
  '0019_hmo_authorization_start_date',
  '0020_remove_legacy_billing',
  '0021_org_feature_registry',
  '0022_remove_legacy_report_reupload',
  '0023_template_occurrence_date',
  '0024_lesson_creation_and_waiver_pay',
  '0025_money_once_and_authorization_overlap',
  '0026_student_create_request',
  '0027_client_legal_hold',
  '0030_browser_access_through_api',
  '0031_form_code_and_employee_access',
  '0032_invitation_declined',
  '0033_support_session_end',
  '0034_participant_agreed_price',
  '0035_remove_unused_bulk_cancel',
  '0036_roster_only_students',
  '0037_client_retention',
  '0038_sealed_client_records',
]);
