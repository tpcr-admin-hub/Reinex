/**
 * An older database, brought up to date with every migration and the snapshot, has the same schema as a
 * new one, and keeps its rows. New files in database/migrations/ join by themselves.
 *
 * The starting points are schemas from git history (a full clone is needed):
 *   - the first schema: before 0001, with rows of every kind the migrations change;
 *   - the same with only 0001 to 0003 applied;
 *   - the same with 0030 (browser access) run ahead of the others;
 *   - the schema of the change that added 0001 to 0005, with those five applied;
 *   - 0001 to 0006 applied, with and without the snapshot of that time, and 0030 ahead or in its turn.
 * Needs a local Supabase Postgres server (throwaway-database.js).
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { applyMigrations, applyAhead, baselineMigrations, readMigrations } from '../../scripts/migrate.js';
import { SETUP_SQL_SCRIPT } from '../../database/setup-sql.js';
import { compareSchemaCatalogs, readSchemaCatalog } from './schema-catalog.js';
import { withThrowawayDatabase } from './throwaway-database.js';
import { SEED_SQL, ids } from './old-schema-rows.js';

const FIRST_SCHEMA = '41c2897c1ffffa6eab41e2ab649689e39e2e2cb2';
const SCHEMA_WITH_FIVE = 'dce8f2e790e939b7f0805803d7d44e71a23346ba';
const SCHEMA_WITH_SIX = '04b5ab2275ec81ad87188fce0e6a5e61026a92e5';

async function snapshotAt(commit) {
  const source = execFileSync('git', ['show', `${commit}:src/lib/setup-sql.js`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  return module.SETUP_SQL_SCRIPT;
}

/** The snapshot after it moved to database/, where it imports the files beside it. */
async function databaseSnapshotAt(commit) {
  const directory = mkdtempSync(path.join(tmpdir(), 'reinex-snapshot-'));
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const names = git('ls-tree', '--name-only', commit, 'database/').split('\n').filter((name) => name.endsWith('.js'));
    writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
    for (const name of names) writeFileSync(path.join(directory, path.basename(name)), git('show', `${commit}:${name}`));
    return (await import(pathToFileURL(path.join(directory, 'setup-sql.js')).href)).SETUP_SQL_SCRIPT;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const files = readMigrations();

async function openWith(connect, snapshot, { seed = false } = {}) {
  const setup = await connect();
  // The older snapshots ended with a statement that needs this extension.
  await setup.query('CREATE EXTENSION pgjwt WITH SCHEMA extensions');
  await setup.query(snapshot);
  if (seed) await setup.query(SEED_SQL);
  await setup.end();
  return connect();
}

async function runByHand(client, migrations) {
  for (const file of migrations) await client.query(`BEGIN;\n${file.body}\nCOMMIT;`);
}

const one = async (client, sql, params) => (await client.query(sql, params)).rows[0];

describe('upgrading an older database', () => {
  let fresh;
  let firstSchema;

  before(async () => {
    firstSchema = await snapshotAt(FIRST_SCHEMA);
    fresh = await withThrowawayDatabase(async ({ connect }) => {
      const client = await connect();
      await baselineMigrations(client, { files });
      const catalog = await readSchemaCatalog(client);
      await client.query(SETUP_SQL_SCRIPT);
      assert.deepEqual(compareSchemaCatalogs(await readSchemaCatalog(client), catalog), [], 'a second run of the snapshot changes nothing');
      return catalog;
    });
  });

  async function assertUpToDate(client) {
    assert.deepEqual(compareSchemaCatalogs(await readSchemaCatalog(client), fresh), []);
    const { rows } = await client.query('SELECT version, checksum FROM public.schema_migrations ORDER BY version');
    assert.deepEqual(rows, files.map(({ version, checksum }) => ({ version, checksum })));
    assert.deepEqual(await applyMigrations(client, { files }), [], 'a second run has nothing to apply');
    assert.deepEqual(compareSchemaCatalogs(await readSchemaCatalog(client), fresh), []);
  }

  async function assertRowsKept(client) {
    const counts = await one(client, `SELECT
      (SELECT count(*)::int FROM public.students) AS students,
      (SELECT count(*)::int FROM public.lesson_instances) AS lessons,
      (SELECT count(*)::int FROM public.lesson_participants) AS participants,
      (SELECT count(*)::int FROM public.org_memberships) AS memberships`);
    assert.deepEqual(counts, { students: 2, lessons: 3, participants: 4, memberships: 2 });

    const { rows: rates } = await client.query(`SELECT pay_basis, rate, effective_date::text AS from_date
      FROM public."RateHistory" ORDER BY pay_basis, effective_date`);
    assert.deepEqual(rates, [
      { pay_basis: 'attendance_hourly', rate: 4500, from_date: '2000-01-01' },
      { pay_basis: 'lesson_hourly', rate: 9000, from_date: '2026-01-01' },
    ]);
    const { rows: prices } = await client.query('SELECT amount, effective_date::text AS from_date FROM public.service_price_history');
    assert.deepEqual(prices, [{ amount: 18000, from_date: '2000-01-01' }]);

    const { rows: settings } = await client.query(
      `SELECT setting_key AS key, client_profile_id, settings_value AS value FROM public.client_settings_history ORDER BY 1`);
    assert.deepEqual(settings, [
      { key: 'price', client_profile_id: ids.client1, value: { amount: 15000 } },
      { key: 'status', client_profile_id: ids.client2, value: 'inactive' },
    ]);
    // 0048: a valid identity number is copied, and an account id becomes the next number.
    const { rows: numbers } = await client.query('SELECT first_name, employee_id, identity_number FROM public."Employees" ORDER BY first_name');
    assert.deepEqual(numbers, [
      { first_name: 'Account id', employee_id: '101', identity_number: null },
      { first_name: 'Identity', employee_id: '000000018', identity_number: '000000018' },
      { first_name: 'Instructor', employee_id: '100', identity_number: null },
      { first_name: 'Nine digits', employee_id: '000000019', identity_number: null },
    ]);
    const waived = await one(client, 'SELECT charge_waived_at IS NOT NULL AS waived, charge_waiver_reason AS reason FROM public.lesson_participants WHERE id = $1', [ids.participantWaived]);
    assert.deepEqual(waived, { waived: true, reason: 'sick' });
    const authorization = await one(client, 'SELECT valid_from IS NOT NULL AS dated, status, expires_at FROM public.hmo_authorizations WHERE id = $1', [ids.authorization]);
    assert.deepEqual(authorization, { dated: true, status: 'active', expires_at: null });
    // An ended one with no past end date ends on the last lesson it covered before the office ended it.
    const { rows: ended } = await client.query(
      "SELECT id, status, expires_at::text AS until FROM public.hmo_authorizations WHERE status <> 'active' ORDER BY id");
    assert.deepEqual(ended, [
      { id: ids.endedOpen, status: 'completed', until: '2026-09-07' },
      { id: ids.endedAhead, status: 'expired', until: '2026-09-06' },
      { id: ids.endedUnused, status: 'completed', until: '2026-08-01' },
      { id: ids.endedNotStarted, status: 'cancelled', until: null },
    ]);
    const { rows: money } = await client.query('SELECT source_type, amount FROM public.ledger_transactions');
    assert.deepEqual(money, [{ source_type: 'manual_payment', amount: 20000 }], 'the payment stays, the stored lesson charge goes');
    const { rows: occurrences } = await client.query(
      'SELECT template_occurrence_date::text AS on_date FROM public.lesson_instances WHERE template_id IS NOT NULL ORDER BY 1');
    assert.deepEqual(occurrences, [{ on_date: '2026-09-06' }, { on_date: '2026-09-13' }]);
  }

  it('from before the first migration, with rows', async () => {
    await withThrowawayDatabase(async ({ connect }) => {
      const client = await openWith(connect, firstSchema, { seed: true });
      assert.equal((await applyMigrations(client, { files })).length, files.length);
      await assertUpToDate(client);
      await assertRowsKept(client);
    });
  });

  it('with only the first three migrations applied by hand', async () => {
    await withThrowawayDatabase(async ({ connect }) => {
      const client = await openWith(connect, firstSchema, { seed: true });
      await runByHand(client, files.slice(0, 3));
      assert.equal((await applyMigrations(client, { files })).length, files.length - 3);
      await assertUpToDate(client);
      await assertRowsKept(client);
    });
  });

  it('after the browser access was closed ahead of the other migrations', async () => {
    await withThrowawayDatabase(async ({ connect }) => {
      const client = await openWith(connect, firstSchema, { seed: true });
      await applyAhead(client, '0030', { files });
      const open = await one(client, `SELECT count(*)::int AS tables FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND has_table_privilege('anon', c.oid, 'SELECT')`);
      assert.equal(open.tables, 0);
      await applyMigrations(client, { files });
      await assertUpToDate(client);
      await assertRowsKept(client);
    });
  });

  it('from the schema of the first five migrations, with the browser access closed ahead', async () => {
    const snapshot = await snapshotAt(SCHEMA_WITH_FIVE);
    await withThrowawayDatabase(async ({ connect }) => {
      const client = await openWith(connect, firstSchema, { seed: true });
      await runByHand(client, files.slice(0, 5));
      await client.query(snapshot);
      await client.query("SELECT set_config('reinex.actor', '', false)");
      await applyAhead(client, '0030', { files });
      await applyMigrations(client, { files });
      await assertUpToDate(client);
      await assertRowsKept(client);
    });
  });

  for (const withSnapshot of [true, false]) {
    for (const ahead of [true, false]) {
      it(`from 0001 to 0006 ${withSnapshot ? 'and their snapshot' : 'without their snapshot'}, 0030 ${ahead ? 'ahead' : 'in its turn'}`, async () => {
        const snapshot = withSnapshot ? await databaseSnapshotAt(SCHEMA_WITH_SIX) : null;
        await withThrowawayDatabase(async ({ connect }) => {
          const client = await openWith(connect, firstSchema, { seed: true });
          await runByHand(client, files.slice(0, 6));
          if (snapshot) await client.query(snapshot);
          await client.query("SELECT set_config('reinex.actor', '', false)");
          if (ahead) await applyAhead(client, '0030', { files });
          assert.equal((await applyMigrations(client, { files })).length, files.length - (ahead ? 7 : 6));
          await assertUpToDate(client);
          await assertRowsKept(client);
        });
      });
    }
  }
});

it('the schema comparison sees a changed column, a grant to a browser role and a policy', async () => {
  await withThrowawayDatabase(async ({ connect }) => {
    const client = await connect();
    await client.query('CREATE TABLE public.notes (id uuid PRIMARY KEY, note text)');
    const expected = await readSchemaCatalog(client);
    await client.query(`
      ALTER TABLE public.notes ALTER COLUMN note SET NOT NULL;
      REVOKE ALL ON public.notes FROM anon;
      CREATE POLICY open ON public.notes FOR SELECT TO anon USING (true);`);
    const names = compareSchemaCatalogs(await readSchemaCatalog(client), expected).map((line) => line.split('\n')[0].split(': ').slice(0, 2).join(': '));
    assert.deepEqual(names, [
      'different: column notes.note',
      'left over: policy notes open',
      'missing: relation privilege notes anon',
    ]);
  });
});
