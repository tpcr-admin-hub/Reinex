/**
 * Rows for the schema before migration 0001 (migrations-upgrade.test.js): one farm with at least one row
 * of every kind that a migration moves, converts or deletes.
 */
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const ids = {
  org: id(1), owner: id(2), instructorUser: id(3), client1: id(11), client2: id(12), student1: id(21), student2: id(22),
  guardian: id(31), employee: id(41), service: id(51), template: id(61), lesson1: id(71), lesson2: id(72), lesson3: id(73),
  participantHmo: id(81), participantWaived: id(82), participantPlanned: id(83), participantSingle: id(84),
  provider: id(91), track: id(92), authorization: id(93), commitment: id(94), account: id(95),
  charge: id(96), payment: id(97), hmoBatch: id(98), claimBatch: id(99),
  endedOpen: id(101), endedAhead: id(102), endedUnused: id(103), endedNotStarted: id(104),
};
const v = Object.fromEntries(Object.entries(ids).map(([name, value]) => [name, `'${value}'`]));

export const SEED_SQL = `
INSERT INTO auth.users (id, email) VALUES (${v.owner}, 'owner@example.test'), (${v.instructorUser}, 'instructor@example.test');
INSERT INTO public.organizations (id, name, slug, created_by, permissions)
  VALUES (${v.org}, 'Old farm', 'old-farm', ${v.owner}, '{"invitation_expiry_seconds": 3600, "can_reupload_legacy_reports": true}');
INSERT INTO public.profiles (id, first_name) VALUES (${v.owner}, 'Owner'), (${v.instructorUser}, 'Instructor')
  ON CONFLICT (id) DO NOTHING;
INSERT INTO public.org_memberships (org_id, user_id, role) VALUES (${v.org}, ${v.owner}, 'owner'), (${v.org}, ${v.instructorUser}, 'member')
  ON CONFLICT DO NOTHING;

INSERT INTO public.client_profiles (id, org_id, first_name, last_name, is_active)
  VALUES (${v.client1}, ${v.org}, 'Client', 'One', true), (${v.client2}, ${v.org}, 'Client', 'Two', false);
INSERT INTO public.students (id, org_id, client_profile_id, special_rate)
  VALUES (${v.student1}, ${v.org}, ${v.client1}, 15000), (${v.student2}, ${v.org}, ${v.client2}, NULL);
INSERT INTO public.guardians (id, org_id, first_name) VALUES (${v.guardian}, ${v.org}, 'Guardian');
INSERT INTO public.client_guardians (org_id, client_profile_id, guardian_id, relationship)
  VALUES (${v.org}, ${v.client1}, ${v.guardian}, 'mother');

INSERT INTO public."Employees" (id, org_id, user_id, first_name, employee_id, payroll_model, current_rate, annual_leave_days)
  VALUES (${v.employee}, ${v.org}, ${v.instructorUser}, 'Instructor', '100', 'hourly', 4500, 12);
INSERT INTO public."Employees" (org_id, first_name, employee_id) VALUES
  (${v.org}, 'Identity', '000000018'), (${v.org}, 'Nine digits', '000000019'), (${v.org}, 'Account id', ${v.owner});
INSERT INTO public."Services" (id, org_id, name, duration_minutes, default_customer_charge_amount)
  VALUES (${v.service}, ${v.org}, 'Riding', 45, 18000);
INSERT INTO public.instructor_profiles (org_id, employee_id) VALUES (${v.org}, ${v.employee});
INSERT INTO public.instructor_service_capabilities (org_id, employee_id, service_id, base_rate, metadata)
  VALUES (${v.org}, ${v.employee}, ${v.service}, 9000, '{"compensation_input": {"amount": 90}}');
INSERT INTO public."RateHistory" (org_id, employee_id, service_id, rate, effective_date)
  VALUES (${v.org}, ${v.employee}, ${v.service}, 9000, '2026-01-01');
INSERT INTO public."Settings" (org_id, key, settings_value) VALUES
  (${v.org}, 'instructor_earnings_policy', '{"no_show": true}'), (${v.org}, 'leave_pay_policy', '{"mode": "legal"}'),
  (${v.org}, 'billing_consumption_policy', '{"no_show": true}'), (${v.org}, 'hmo_non_attendance_billing_policy', '{"no_show": "hmo_coverage"}');

INSERT INTO public.lesson_templates (id, org_id, student_id, instructor_employee_id, service_id, day_of_week, time_of_day, duration_minutes, valid_from)
  VALUES (${v.template}, ${v.org}, ${v.student1}, ${v.employee}, ${v.service}, 'sunday', '16:00', 45, '2026-09-01');
INSERT INTO public.lesson_instances (id, org_id, template_id, datetime_start, duration_minutes, instructor_employee_id, service_id, status, created_source) VALUES
  (${v.lesson1}, ${v.org}, ${v.template}, '2026-09-06T13:00:00Z', 45, ${v.employee}, ${v.service}, 'completed', 'weekly_generation'),
  (${v.lesson2}, ${v.org}, ${v.template}, '2026-09-13T13:00:00Z', 45, ${v.employee}, ${v.service}, 'scheduled', 'weekly_generation'),
  (${v.lesson3}, ${v.org}, NULL, '2026-09-07T13:00:00Z', 45, ${v.employee}, ${v.service}, 'completed', 'one_time');

INSERT INTO public.hmo_providers (id, org_id, name) VALUES (${v.provider}, ${v.org}, 'Fund');
INSERT INTO public.hmo_provider_tracks (id, org_id, provider_id, service_id, name, default_customer_charge_amount, default_insurer_claim_amount)
  VALUES (${v.track}, ${v.org}, ${v.provider}, ${v.service}, 'Track', 3000, 12000);
INSERT INTO public.hmo_authorizations (id, org_id, student_id, service_id, provider_id, provider_track_id, authorized_lessons, covered_customer_charge_amount, covered_insurer_claim_amount)
  VALUES (${v.authorization}, ${v.org}, ${v.student1}, ${v.service}, ${v.provider}, ${v.track}, 12, 3000, 12000);
-- Ended by the office with no end date, or with one still ahead.
INSERT INTO public.hmo_authorizations (id, org_id, student_id, service_id, provider_id, provider_track_id, authorized_lessons, covered_customer_charge_amount, covered_insurer_claim_amount, status, valid_from, expires_at, updated_at) VALUES
  (${v.endedOpen}, ${v.org}, ${v.student2}, ${v.service}, ${v.provider}, ${v.track}, 5, 3000, 12000, 'completed', '2026-08-01', NULL, '2026-09-30T09:00:00Z'),
  (${v.endedAhead}, ${v.org}, ${v.student1}, ${v.service}, ${v.provider}, ${v.track}, 5, 3000, 12000, 'expired', '2026-08-01', '2099-12-31', '2026-09-10T09:00:00Z'),
  (${v.endedUnused}, ${v.org}, ${v.student2}, ${v.service}, ${v.provider}, ${v.track}, 0, 3000, 12000, 'completed', '2026-08-01', NULL, '2026-09-30T09:00:00Z'),
  (${v.endedNotStarted}, ${v.org}, ${v.student2}, ${v.service}, ${v.provider}, ${v.track}, 5, 3000, 12000, 'expired', '2099-01-01', NULL, '2026-09-30T09:00:00Z');
INSERT INTO public.commitments (id, org_id, student_id, service_id, commitment_type, total_amount, hmo_authorization_id)
  VALUES (${v.commitment}, ${v.org}, ${v.student1}, ${v.service}, 'hmo', 180000, ${v.authorization});

INSERT INTO public.lesson_participants (id, org_id, lesson_instance_id, client_profile_id, student_id, participant_status, price_charged, commitment_id, metadata) VALUES
  (${v.participantHmo}, ${v.org}, ${v.lesson1}, ${v.client1}, ${v.student1}, 'attended', 3000, ${v.commitment}, '{"workflow": {"student_billing": {"amount": 3000}}}'),
  (${v.participantWaived}, ${v.org}, ${v.lesson1}, ${v.client2}, ${v.student2}, 'no_show', 18000, NULL, '{}'),
  (${v.participantPlanned}, ${v.org}, ${v.lesson2}, ${v.client1}, ${v.student1}, 'scheduled', NULL, NULL, '{}'),
  (${v.participantSingle}, ${v.org}, ${v.lesson3}, ${v.client2}, ${v.student2}, 'attended', 18000, NULL, '{}');
INSERT INTO public.grace_cancellation_requests (org_id, lesson_participant_id, created_by, reason)
  VALUES (${v.org}, ${v.participantWaived}, ${v.owner}, 'sick');
INSERT INTO public.lesson_earnings (org_id, employee_id, lesson_instance_id, rate_used, payout_amount)
  VALUES (${v.org}, ${v.employee}, ${v.lesson1}, 9000, 6750);

INSERT INTO public.ledger_accounts (id, org_id, account_type, student_id) VALUES (${v.account}, ${v.org}, 'student', ${v.student1});
INSERT INTO public.ledger_transactions (id, org_id, client_profile_id, student_id, transaction_type, usage_type, amount, ledger_account_id, direction, effective_at, source_type, lesson_participant_id) VALUES
  (${v.charge}, ${v.org}, ${v.client1}, ${v.student1}, 'DEBIT', 'standard', 3000, ${v.account}, 'DEBIT', '2026-09-06T13:00:00Z', 'lesson_charge', ${v.participantHmo}),
  (${v.payment}, ${v.org}, ${v.client1}, ${v.student1}, 'CREDIT', 'manual_topup', 20000, ${v.account}, 'CREDIT', '2026-09-08T09:00:00Z', 'manual_payment', NULL);
INSERT INTO public.hmo_invoice_batches (id, org_id, hmo_provider_id, status, submitted_at) VALUES (${v.hmoBatch}, ${v.org}, ${v.provider}, 'submitted', '2026-10-01T09:00:00Z');
INSERT INTO public.hmo_invoice_batch_items (org_id, batch_id, ledger_transaction_id, amount, status, lesson_participant_id, hmo_authorization_id, hmo_provider_id)
  VALUES (${v.org}, ${v.hmoBatch}, ${v.charge}, 12000, 'submitted', ${v.participantHmo}, ${v.authorization}, ${v.provider});
INSERT INTO public.claim_batches (id, org_id, period_start, period_end) VALUES (${v.claimBatch}, ${v.org}, '2026-09-01', '2026-09-30');
INSERT INTO public.instance_locks (org_id, lesson_instance_id, lock_source_type, lock_source_id, lock_reason)
  VALUES (${v.org}, ${v.lesson3}, 'claim_batch', ${v.claimBatch}, 'claimed');

INSERT INTO public.employee_attendance_records (org_id, employee_id, attendance_date, status, worked_minutes)
  VALUES (${v.org}, ${v.employee}, '2026-09-06', 'present', 240);
INSERT INTO public.active_routing (org_id, category, routing_info) VALUES (${v.org}, 'form_submission', '{"otp_code": "123456"}');
INSERT INTO public.audit_log (org_id, actor_user_id, event_type) VALUES (${v.org}, ${v.owner}, 'student.created');
`;
