/**
 * scripts/migrate.js against a database of its own: what it applies, when it stops, and what it leaves
 * behind. Needs a local Supabase Postgres server (throwaway-database.js).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { applyAhead, applyMigrations, baselineMigrations, listMigrations } from '../../scripts/migrate.js';
import { withThrowawayDatabase } from './throwaway-database.js';

const migration = (version, sql, { record = true } = {}) => ({
  version,
  checksum: `sum of ${version}`,
  body: `${sql};${record ? `INSERT INTO public.schema_migrations (version) VALUES ('${version}') ON CONFLICT DO NOTHING;` : ''}`,
});
const BASE = `
  CREATE TABLE public.organizations (id int);
  CREATE TABLE public.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.steps (n int);`;
const step = (n, options) => migration(`000${n}_step`, `INSERT INTO public.steps VALUES (${n})`, options);
const SNAPSHOT = 'INSERT INTO public.steps VALUES (100); SELECT \'snapshot output\'';

async function withBase(work) {
  await withThrowawayDatabase(async ({ connect, url }) => {
    const client = await connect();
    await client.query(BASE);
    const steps = async () => (await client.query('SELECT n FROM public.steps ORDER BY ctid')).rows.map((row) => row.n);
    await work({ client, connect, url, steps });
  });
}

it('applies the pending files in order, then the snapshot, and never repeats a file', async () => {
  await withBase(async ({ client, steps }) => {
    await client.query("INSERT INTO public.schema_migrations (version) VALUES ('0001_step')");
    const files = [step(1), step(2), step(3)];
    assert.deepEqual(await applyMigrations(client, { files, snapshot: SNAPSHOT }), ['0002_step', '0003_step']);
    assert.deepEqual(await steps(), [2, 3, 100]);
    assert.deepEqual(await applyMigrations(client, { files, snapshot: SNAPSHOT }), []);
    assert.deepEqual(await steps(), [2, 3, 100, 100]);
    const { rows } = await client.query('SELECT checksum FROM public.schema_migrations ORDER BY version');
    assert.deepEqual(rows.map((row) => row.checksum), files.map((file) => file.checksum), 'the file run by hand has its checksum too');
  });
});

it('says that there is work when a file is pending or the snapshot changed, and only then', async () => {
  await withBase(async ({ client }) => {
    const work = async (files, snapshot) => (await listMigrations(client, { files, snapshot, log() {} })).work;
    assert.equal(await work([step(1)], SNAPSHOT), true, 'a pending file, and a database that never recorded a snapshot');
    await applyMigrations(client, { files: [step(1)], snapshot: SNAPSHOT });
    assert.equal(await work([step(1)], SNAPSHOT), false);
    assert.equal(await work([step(1), step(2)], SNAPSHOT), true);
    assert.equal(await work([step(1)], `${SNAPSHOT};`), true);
  });
});

it('stops on the first failure: the failed file leaves nothing, the later ones and the snapshot do not run', async () => {
  await withBase(async ({ client, steps }) => {
    const broken = migration('0002_step', 'INSERT INTO public.steps VALUES (2); SELECT 1/0');
    await assert.rejects(applyMigrations(client, { files: [step(1), broken, step(3)], snapshot: SNAPSHOT }), /^Error: 0002_step failed and was rolled back \(SQLSTATE 22012\)$/);
    assert.deepEqual(await steps(), [1]);
    assert.deepEqual(await applyMigrations(client, { files: [step(1), step(2), step(3)], snapshot: SNAPSHOT }), ['0002_step', '0003_step'], 'the lock is free and the run continues');
  });
});

it('refuses a file that does not record itself, a changed file and a gap, before anything runs', async () => {
  await withBase(async ({ client, steps }) => {
    await assert.rejects(applyMigrations(client, { files: [step(1, { record: false })], snapshot: SNAPSHOT }), /did not record itself/);
    assert.deepEqual(await steps(), []);
    await applyMigrations(client, { files: [step(2)], snapshot: SNAPSHOT });
    await assert.rejects(applyMigrations(client, { files: [step(1), step(2)], snapshot: SNAPSHOT }), /nothing was changed: not applied although a later one is: 0001_step/);
    await assert.rejects(applyMigrations(client, { files: [{ ...step(2), checksum: 'edited' }], snapshot: SNAPSHOT }), /changed after they were applied: 0002_step/);
    const list = await listMigrations(client, { files: [step(3)] });
    assert.deepEqual(list.problems, ['applied in the database but missing from this checkout: 0002_step']);
    assert.deepEqual(await steps(), [2, 100]);
  });
});

it('two runs cannot work at the same time', async () => {
  await withBase(async ({ client, connect, steps }) => {
    const slow = applyMigrations(client, { files: [migration('0001_step', 'SELECT pg_sleep(1.5)')], snapshot: SNAPSHOT });
    const other = await connect();
    let running = false;
    while (!running) {
      running = (await other.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS held")).rows[0].held;
    }
    await assert.rejects(applyMigrations(other, { files: [step(1)], snapshot: SNAPSHOT }), /another migration run holds the lock/);
    await slow;
    assert.deepEqual(await steps(), [100]);
  });
});

it('only the file written for it runs ahead of its turn', async () => {
  await withBase(async ({ client, steps }) => {
    const ahead = migration('0030_browser_access_through_api', 'INSERT INTO public.steps VALUES (30)', { record: false });
    await assert.rejects(applyAhead(client, '0001', { files: [step(1), ahead] }), /only these files/);
    await applyAhead(client, '0030', { files: [step(1), ahead] });
    assert.deepEqual(await steps(), [30]);
  });
});

it('--baseline is only for a new database, and --apply only for one that has the schema', async () => {
  const files = [migration('0001_step', 'DROP TABLE IF EXISTS public.old_table')];
  const snapshot = `CREATE TABLE IF NOT EXISTS public.organizations (id int);
    CREATE TABLE IF NOT EXISTS public.schema_migrations (version text PRIMARY KEY);`;
  await withThrowawayDatabase(async ({ connect }) => {
    const client = await connect();
    await assert.rejects(applyMigrations(client, { files, snapshot }), /build a new one with --baseline/);
    await client.query('CREATE TABLE public.organizations (id int); CREATE TABLE public.old_table (id int)');
    await assert.rejects(baselineMigrations(client, { files, snapshot }), /old schema \(table old_table\)/);
    await client.query('DROP TABLE public.old_table; INSERT INTO public.organizations VALUES (1)');
    await assert.rejects(baselineMigrations(client, { files, snapshot }), /already holds organizations/);
    await client.query('DROP TABLE public.organizations');
    assert.deepEqual(await baselineMigrations(client, { files, snapshot }), ['0001_step']);
    await assert.rejects(baselineMigrations(client, { files, snapshot }), /already recorded/);
    assert.deepEqual(await applyMigrations(client, { files, snapshot }), []);
  });
});

it('the command builds a new database, prints only names and counts, and then finds nothing pending', async () => {
  await withThrowawayDatabase(async ({ url }) => {
    const run = (...args) => spawnSync(process.execPath, ['scripts/migrate.js', ...args], {
      encoding: 'utf8', env: { ...process.env, MIGRATION_DATABASE_URL: url },
    });
    const baseline = run('--baseline');
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.match(baseline.stdout, /^snapshot applied\n\d+ migrations recorded as applied\n$/);
    const list = run();
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /\n\d+ applied, 0 pending\nsnapshot applied\n$/);
  });
});
