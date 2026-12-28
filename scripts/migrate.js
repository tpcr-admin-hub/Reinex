#!/usr/bin/env node
/**
 * migrate.js
 *
 * Applies database/migrations/ and the snapshot (database/setup-sql.js) to one database.
 *
 *   node scripts/migrate.js                 list: applied, pending and problems (read only)
 *   node scripts/migrate.js --apply         run the pending files in order, then the snapshot
 *   node scripts/migrate.js --baseline      new database only: build it from the snapshot (or accept
 *                                           one just built from it) and record every file as applied
 *   node scripts/migrate.js --ahead 0030    run one file that may run before its turn (AHEAD_OF_TURN)
 *   --verbose                               print the database's error text (refused on GitHub
 *                                           Actions, whose logs are public: it may hold row data)
 *
 * MIGRATION_DATABASE_URL  the connection string. A direct or session-pooler connection: the lock
 *                         belongs to the session, so the transaction pooler (port 6543) is refused.
 * MIGRATION_DATABASE_CA   the server's CA certificate (PEM text). Required unless the database is on
 *                         this machine: the connection is always encrypted and verified.
 *
 * Neither value is ever printed, and connection errors show only their code.
 * Exit codes: 0 done, 1 failed or the list found a problem, 2 wrong usage or missing settings.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { SETUP_SQL_SCRIPT } from '../database/setup-sql.js';

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations');

// Any two runs against one database use the same key, so they cannot run together.
const ADVISORY_LOCK_KEY = 7346539001;
// Files written to run also before the ones above them; in their turn they run again.
const AHEAD_OF_TURN = new Set(['0030_browser_access_through_api']);
const LOCK_TIMEOUT = '10s';
const STATEMENT_TIMEOUT = '15min';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** An error whose message is safe to print: it never holds row data or connection details. */
export class MigrationError extends Error {
  constructor(message, { cause, exitCode = 1 } = {}) {
    super(message, cause ? { cause } : undefined);
    this.exitCode = exitCode;
  }
}

/** The same content has the same checksum with Windows and Unix line endings. */
function normalizeSql(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

export function checksumOf(text) {
  return createHash('sha256').update(normalizeSql(text), 'utf8').digest('hex');
}

/**
 * The statements between the file's own BEGIN and COMMIT. The runner opens the transaction itself, so
 * the version row, its check and the checksum are in it too. A file with any other shape is refused.
 */
export function migrationBody(name, text) {
  const lines = normalizeSql(text).split('\n');
  const at = (keyword) => lines.flatMap((line, index) => (new RegExp(`^${keyword}\\s*;\\s*$`, 'i').test(line) ? [index] : []));
  const begins = at('BEGIN');
  const commits = at('COMMIT');
  if (begins.length !== 1 || commits.length !== 1 || begins[0] > commits[0]) {
    throw new MigrationError(`${name}: a migration has exactly one BEGIN; and one COMMIT; line`);
  }
  const outside = [...lines.slice(0, begins[0]), ...lines.slice(commits[0] + 1)];
  if (outside.some((line) => line.trim() && !line.trim().startsWith('--'))) {
    throw new MigrationError(`${name}: only comments may stand outside BEGIN and COMMIT`);
  }
  return lines.slice(begins[0] + 1, commits[0]).join('\n');
}

export function readMigrations(directory = MIGRATIONS_DIR) {
  const names = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort();
  const numbers = new Set();
  return names.map((file) => {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file);
    if (!match) throw new MigrationError(`${file}: the name must be NNNN_lower_case.sql`);
    if (numbers.has(match[1])) throw new MigrationError(`${file}: the number ${match[1]} is used twice`);
    numbers.add(match[1]);
    const text = readFileSync(path.join(directory, file), 'utf8');
    const version = file.slice(0, -'.sql'.length);
    return { version, body: migrationBody(version, text), checksum: checksumOf(text) };
  });
}

/** Compares the files with the rows of schema_migrations. */
export function planMigrations(files, rows) {
  const applied = new Map(rows.map((row) => [row.version, row.checksum ?? null]));
  const known = new Set(files.map((file) => file.version));
  const pending = files.filter((file) => !applied.has(file.version));
  const lastApplied = files.filter((file) => applied.has(file.version) && !AHEAD_OF_TURN.has(file.version)).at(-1)?.version ?? null;
  return {
    applied: files.filter((file) => applied.has(file.version)),
    pending,
    // Applied here, but this checkout does not know it: the checkout is older than the database.
    unknown: [...applied.keys()].filter((version) => !known.has(version)).sort(),
    // Changed after it was applied: the database does not hold what the file says.
    changed: files.filter((file) => applied.get(file.version) && applied.get(file.version) !== file.checksum),
    // Skipped: running it after a later one is an order nobody tested.
    skipped: lastApplied ? pending.filter((file) => file.version < lastApplied) : [],
  };
}

export function planProblems(plan) {
  const names = (items) => items.map((item) => item.version ?? item).join(', ');
  return [
    plan.unknown.length && `applied in the database but missing from this checkout: ${names(plan.unknown)}`,
    plan.changed.length && `changed after they were applied: ${names(plan.changed)}`,
    plan.skipped.length && `not applied although a later one is: ${names(plan.skipped)}`,
  ].filter(Boolean);
}

async function relationExists(client, name) {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS found', [`public.${name}`]);
  return rows[0].found;
}

async function readAppliedRows(client) {
  if (!(await relationExists(client, 'schema_migrations'))) return [];
  // The checksum column is added by the first --apply; read it only when it is there.
  const { rows } = await client.query(
    "SELECT version, to_jsonb(m) ->> 'checksum' AS checksum FROM public.schema_migrations AS m ORDER BY version",
  );
  return rows;
}

/** One transaction. A failure is reported as the step's name and the SQLSTATE; the rest is the cause. */
async function inTransaction(client, label, work) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'; SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(`${label} failed and was rolled back (SQLSTATE ${error?.code || 'unknown'})`, { cause: error });
  }
}

async function withLock(client, work) {
  const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [ADVISORY_LOCK_KEY]);
  if (!rows[0].locked) throw new MigrationError('another migration run holds the lock; nothing was changed');
  try {
    return await work();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {});
  }
}

const ADD_CHECKSUM_COLUMN = 'ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum text';

/** The checksum of the snapshot that ran last, kept as the comment of schema_migrations; null when unknown. */
async function readSnapshotChecksum(client) {
  const { rows } = await client.query("SELECT obj_description(to_regclass('public.schema_migrations'), 'pg_class') AS note");
  return /^snapshot ([0-9a-f]{64})$/.exec(rows[0].note ?? '')?.[1] ?? null;
}

async function applySnapshot(client, snapshot, log) {
  // The results of the script are never read or printed.
  await inTransaction(client, 'the snapshot', async () => {
    await client.query(snapshot);
    await client.query(`COMMENT ON TABLE public.schema_migrations IS 'snapshot ${checksumOf(snapshot)}'`);
  });
  await client.query("NOTIFY pgrst, 'reload schema'");
  log('snapshot applied');
}

export async function listMigrations(client, { files = readMigrations(), snapshot = SETUP_SQL_SCRIPT, log = () => {} } = {}) {
  const plan = planMigrations(files, await readAppliedRows(client));
  for (const file of plan.applied) log(`applied  ${file.version}`);
  for (const file of plan.pending) log(`pending  ${file.version}`);
  log(`${plan.applied.length} applied, ${plan.pending.length} pending`);
  const snapshotChanged = (await readSnapshotChecksum(client)) !== checksumOf(snapshot);
  log(`snapshot ${snapshotChanged ? 'pending' : 'applied'}`);
  // Nothing to do only when both are known to be up to date.
  return { ...plan, problems: planProblems(plan), work: plan.pending.length > 0 || snapshotChanged };
}

export async function applyMigrations(client, { files = readMigrations(), snapshot = SETUP_SQL_SCRIPT, log = () => {} } = {}) {
  return withLock(client, async () => {
    if (!(await relationExists(client, 'organizations'))) {
      throw new MigrationError('this database has no Reinex schema: build a new one with --baseline');
    }
    const rows = await readAppliedRows(client);
    if (!rows.length && (await relationExists(client, 'history_log'))) {
      throw new MigrationError('this database was built from the snapshot and has no recorded migrations: run --baseline');
    }
    const plan = planMigrations(files, rows);
    const problems = planProblems(plan);
    if (problems.length) throw new MigrationError(`nothing was changed: ${problems.join('; ')}`);

    for (const file of plan.pending) {
      await inTransaction(client, file.version, async () => {
        await client.query(file.body);
        await client.query(ADD_CHECKSUM_COLUMN);
        const recorded = await client.query(
          'UPDATE public.schema_migrations SET checksum = $2 WHERE version = $1', [file.version, file.checksum],
        );
        if (recorded.rowCount !== 1) {
          throw new MigrationError(`${file.version} did not record itself in schema_migrations and was rolled back`);
        }
      });
      log(`applied  ${file.version}`);
    }

    await applySnapshot(client, snapshot, log);
    // Files that were run by hand have no checksum yet: from now on, a change to them is noticed.
    await inTransaction(client, 'recording checksums', async () => {
      await client.query(ADD_CHECKSUM_COLUMN);
      for (const file of files) {
        await client.query(
          'UPDATE public.schema_migrations SET checksum = $2 WHERE version = $1 AND checksum IS NULL', [file.version, file.checksum],
        );
      }
    });
    return plan.pending.map((file) => file.version);
  });
}

/**
 * Runs one file of AHEAD_OF_TURN now, whatever else is pending. The file decides whether it is recorded;
 * --apply finishes what it could not do yet, because the snapshot repeats it.
 */
export async function applyAhead(client, number, { files = readMigrations(), log = () => {} } = {}) {
  const file = files.find((item) => AHEAD_OF_TURN.has(item.version) && item.version.startsWith(`${number}_`));
  if (!file) throw new MigrationError(`only these files may run before their turn: ${[...AHEAD_OF_TURN].join(', ')}`, { exitCode: 2 });
  return withLock(client, async () => {
    if (!(await relationExists(client, 'organizations'))) throw new MigrationError('this database has no Reinex schema');
    await inTransaction(client, file.version, () => client.query(file.body));
    await client.query("NOTIFY pgrst, 'reload schema'");
    log(`done: ${file.version} ran ahead of its turn`);
  });
}

/** The tables the migrations drop and the snapshot does not create: one of them marks an old schema. */
export function removedTables(files, snapshot = SETUP_SQL_SCRIPT) {
  const names = new Set();
  for (const file of files) {
    for (const match of file.body.matchAll(/^\s*DROP TABLE (?:IF EXISTS )?(?:public\.)?"?(\w+)"?/gim)) names.add(match[1]);
  }
  return [...names].filter((name) => !new RegExp(`CREATE TABLE IF NOT EXISTS public\\."?${name}"?\\s*\\(`).test(snapshot));
}

export async function baselineMigrations(client, { files = readMigrations(), snapshot = SETUP_SQL_SCRIPT, log = () => {} } = {}) {
  return withLock(client, async () => {
    if ((await readAppliedRows(client)).length) throw new MigrationError('migrations are already recorded here: use --apply');
    if (await relationExists(client, 'organizations')) {
      const { rows } = await client.query('SELECT EXISTS (SELECT 1 FROM public.organizations) AS used');
      if (rows[0].used) throw new MigrationError('this database already holds organizations: --baseline is only for a new one');
      for (const name of removedTables(files, snapshot)) {
        if (await relationExists(client, name)) {
          throw new MigrationError(`this database has an old schema (table ${name}): use --apply`);
        }
      }
    }
    await applySnapshot(client, snapshot, log);
    await inTransaction(client, 'recording the versions', async () => {
      await client.query(ADD_CHECKSUM_COLUMN);
      for (const file of files) {
        await client.query('INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)', [file.version, file.checksum]);
      }
    });
    log(`${files.length} migrations recorded as applied`);
    return files.map((file) => file.version);
  });
}

/** The pg client settings for the connection string, or a MigrationError that never repeats it. */
export function connectionConfig(env) {
  const raw = String(env.MIGRATION_DATABASE_URL || '').trim();
  const usage = (message) => new MigrationError(message, { exitCode: 2 });
  if (!raw) throw usage('MIGRATION_DATABASE_URL is not set');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw usage('MIGRATION_DATABASE_URL is not a valid connection string (encode special characters in the password)');
  }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname) throw usage('MIGRATION_DATABASE_URL must start with postgresql://');
  if (url.port === '6543') throw usage('MIGRATION_DATABASE_URL uses the transaction pooler (port 6543): use the direct or session connection');
  // Options in the string (host, sslmode) would override the checks here.
  url.search = '';
  const config = {
    connectionString: url.toString(),
    application_name: 'reinex-migrate',
    connectionTimeoutMillis: 15000,
  };
  if (LOOPBACK_HOSTS.has(url.hostname)) return { ...config, ssl: false };
  const ca = String(env.MIGRATION_DATABASE_CA || '').trim();
  if (!ca) throw usage('MIGRATION_DATABASE_CA is not set: the CA certificate is required for a database on another machine');
  return { ...config, ssl: { ca, rejectUnauthorized: true } };
}

export async function connect(env = process.env) {
  const client = new pg.Client(connectionConfig(env));
  // A connection lost between queries is reported by the next query; without this it ends the process.
  client.on('error', () => {});
  // Only what a file reports on purpose ("0023: 4 lessons ..."), which by rule holds counts and no row data.
  client.on('notice', (notice) => {
    if (/^(\d{4}|setup-sql): /.test(notice.message)) console.log(`note     ${notice.message}`);
  });
  try {
    await client.connect();
  } catch (error) {
    // The driver's text can hold the host or the user name.
    throw new MigrationError(`could not connect to the database (${error?.code || 'connection failed'})`);
  }
  return client;
}

const USAGE = 'Usage: node scripts/migrate.js [--list | --apply | --baseline | --ahead NNNN] [--verbose]';

async function main(argv, env) {
  const modes = argv.filter((arg) => arg !== '--verbose');
  const mode = modes[0] ?? '--list';
  if (modes.length > (mode === '--ahead' ? 2 : 1) || !['--list', '--apply', '--baseline', '--ahead'].includes(mode)) throw new MigrationError(USAGE, { exitCode: 2 });
  const verbose = argv.includes('--verbose');
  if (verbose && env.GITHUB_ACTIONS) throw new MigrationError('--verbose is refused on GitHub Actions: its logs are public', { exitCode: 2 });

  const log = (line) => console.log(line);
  const files = readMigrations();
  const client = await connect(env);
  try {
    if (mode === '--list') {
      const { problems, work } = await listMigrations(client, { files, log });
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `work=${work}\n`);
      if (problems.length) throw new MigrationError(problems.join('; '));
    } else if (mode === '--apply') {
      const applied = await applyMigrations(client, { files, log });
      log(`done: ${applied.length} migrations applied`);
    } else if (mode === '--ahead') {
      await applyAhead(client, modes[1], { files, log });
    } else {
      await baselineMigrations(client, { files, log });
    }
  } catch (error) {
    if (verbose) {
      const cause = error.cause ?? error;
      console.error([cause.message, cause.detail, cause.where].filter(Boolean).join('\n'));
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch((error) => {
    const safe = error instanceof MigrationError ? error.message : `unexpected failure (${error?.code || error?.name || 'error'})`;
    console.error(`migrate: ${safe}`);
    process.exitCode = error?.exitCode ?? 1;
  });
}
