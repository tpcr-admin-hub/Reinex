/**
 * billing_charge_facts right after a large insert (an import of a farm's year, a long generation),
 * before Postgres has statistics of the new rows: a plan made for "one row" once ran for minutes,
 * past the 8-second limit of a request. The rows are inserted in an open transaction, so the
 * automatic statistics cannot catch up during the test. Needs a local Supabase Postgres server
 * (throwaway-database.js).
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { SETUP_SQL_SCRIPT } from '../../database/setup-sql.js';
import { withThrowawayDatabase } from './throwaway-database.js';

const EARLIER_ORG = '0a0a0a0a-0000-4000-8000-000000000001';
const NEW_ORG = '0a0a0a0a-0000-4000-8000-000000000002';

/** `students` clients with a weekly lesson each for a year; two in five have an HMO authorization. */
function insertYear(orgId, students) {
  const org = `'${orgId}'::uuid`;
  return `
    CREATE TEMP TABLE st ON COMMIT DROP AS SELECT i, gen_random_uuid() AS student, gen_random_uuid() AS client,
      gen_random_uuid() AS account, gen_random_uuid() AS auth FROM generate_series(0, ${students - 1}) AS i;
    CREATE TEMP TABLE sv ON COMMIT DROP AS SELECT i, gen_random_uuid() AS id FROM generate_series(0, 4) AS i;
    CREATE TEMP TABLE em ON COMMIT DROP AS SELECT i, gen_random_uuid() AS id FROM generate_series(0, 24) AS i;
    CREATE TEMP TABLE le ON COMMIT DROP AS SELECT st.*, week, gen_random_uuid() AS lesson, gen_random_uuid() AS participant
      FROM st, generate_series(0, 51) AS week;
    INSERT INTO public."Services" (id, org_id, name, duration_minutes) SELECT id, ${org}, 's' || i, 45 FROM sv;
    INSERT INTO public."Employees" (id, org_id, first_name, last_name, employee_id) SELECT id, ${org}, 'e' || i, 'x', 'e' || i FROM em;
    INSERT INTO public.client_profiles (id, org_id, first_name, last_name) SELECT client, ${org}, 'c' || i, 'x' FROM st;
    INSERT INTO public.students (id, org_id, client_profile_id) SELECT student, ${org}, client FROM st;
    INSERT INTO public.hmo_authorizations (id, org_id, student_id, service_id, provider_id, provider_track_id, authorized_lessons, valid_from, expires_at)
      SELECT auth, ${org}, student, sv.id, gen_random_uuid(), gen_random_uuid(), 40, '2026-01-01', '2026-12-31'
      FROM st JOIN sv ON sv.i = st.i % 5 WHERE st.i % 5 < 2;
    INSERT INTO public.lesson_instances (id, org_id, datetime_start, duration_minutes, instructor_employee_id, service_id, status, created_source)
      SELECT lesson, ${org}, '2026-01-01 10:00+02'::timestamptz + week * interval '7 days', 45, em.id, sv.id, 'scheduled', 'one_time'
      FROM le JOIN sv ON sv.i = le.i % 5 JOIN em ON em.i = le.i % 25;
    INSERT INTO public.lesson_participants (id, org_id, lesson_instance_id, client_profile_id, student_id, participant_status)
      SELECT participant, ${org}, lesson, client, student, 'attended' FROM le;
    INSERT INTO public.insurance_submissions (org_id, lesson_participant_id, hmo_authorization_id)
      SELECT ${org}, participant, auth FROM le WHERE i % 5 < 2 AND week < 25;
    INSERT INTO public.ledger_accounts (id, org_id, account_type, client_profile_id) SELECT account, ${org}, 'client_profile', client FROM st;
    INSERT INTO public.ledger_transactions (org_id, ledger_account_id, client_profile_id, direction, amount, source_type, effective_at)
      SELECT ${org}, account, client, 'CREDIT', 100, 'manual_payment', '2026-01-01'::timestamptz + month * interval '30 days'
      FROM st, generate_series(0, 10) AS month;`;
}

it('answers within the request limit for a year of lessons the statistics do not know yet', async () => {
  await withThrowawayDatabase(async ({ connect }) => {
    const db = await connect();
    await db.query(SETUP_SQL_SCRIPT);
    // Only the rows matter here, not the triggers and references around them.
    await db.query("SET session_replication_role = 'replica'");
    await db.query(`BEGIN; ${insertYear(EARLIER_ORG, 20)} COMMIT; ANALYZE;`);
    await db.query(`BEGIN; ${insertYear(NEW_ORG, 500)}`);
    await db.query("SET LOCAL statement_timeout = '8s'");
    const facts = async (...args) => {
      const marks = [NEW_ORG, ...args].map((_, index) => `$${index + 1}`).join(', ');
      const { rows } = await db.query(`SELECT public.billing_charge_facts(${marks}) AS facts`, [NEW_ORG, ...args]);
      return rows[0].facts;
    };
    assert.equal((await facts()).participants.length, 26000);
    assert.equal((await facts(null, '2026-11-01', '2026-11-30')).clients.length, 500);
    const { rows: [{ client }] } = await db.query('SELECT client FROM st WHERE i = 0');
    assert.equal((await facts(client)).participants.length, 52);
    await db.query('ROLLBACK');
  });
});
