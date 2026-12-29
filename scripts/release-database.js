#!/usr/bin/env node
/**
 * release-database.js
 *
 * The database steps of a release (.github/workflows/azure-static-web-apps-*.yml). The log is public:
 * it gets file names of migrations, sizes and statuses, never what a tool or the API printed.
 *
 *   node scripts/release-database.js plan     what is pending, read through the live site; for the approval
 *   node scripts/release-database.js backup   a full dump, encrypted and uploaded. Fails unless it was verified
 *   node scripts/release-database.js ready    after the deploy: /api/health/ready
 *
 *   APP_API_BASE_URL, BACKUP_SERVICE_KEY            plan, backup (ready: the address only)
 *   MIGRATION_DATABASE_URL, MIGRATION_DATABASE_CA   backup
 *   BACKUP_PUBLIC_KEY   backup: the age recipient ("age1..."). Its private key is only with the owner.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, openAsBlob, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { connectionConfig, planMigrations, planProblems, readMigrations } from './migrate.js';

// The image of the Supabase CLI in use. Its pg_dump must not be older than the server.
const POSTGRES_IMAGE = 'public.ecr.aws/supabase/postgres:17.6.1.106';
const DUMPS = { roles: ['--role-only'], schema: [], data: ['--data-only', '--use-copy'] };
// Tables a dump of this system always has. Without them it is not a backup, whatever its size.
const DATA_MUST_HAVE = ['"auth"."users"', '"public"."students"', '"public"."schema_migrations"'];

/** An error whose message is safe for the public log. */
class ReleaseError extends Error {}

function need(env, ...names) {
  const missing = names.filter((name) => !String(env[name] || '').trim());
  if (missing.length) throw new ReleaseError(`not set: ${missing.join(', ')}`);
}

export async function callApi(env, body, { fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(`${env.APP_API_BASE_URL.replace(/\/+$/, '')}/api/release-backup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-backup-service-key': env.BACKUP_SERVICE_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60 * 1000),
    });
  } catch {
    throw new ReleaseError(`${body.action}: the site did not answer`);
  }
  if (response.status !== 200) throw new ReleaseError(`${body.action}: HTTP status ${response.status}`);
  return response.json().catch(() => { throw new ReleaseError(`${body.action}: the answer is not JSON`); });
}

/** The text for the approval. A site that cannot answer does not stop a release that may repair it. */
export async function describePlan(env, { files = readMigrations(), fetchImpl } = {}) {
  let applied;
  try {
    need(env, 'APP_API_BASE_URL', 'BACKUP_SERVICE_KEY');
    ({ applied } = await callApi(env, { action: 'plan' }, { fetchImpl }));
    if (!Array.isArray(applied)) throw new ReleaseError('plan: the answer has no list');
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    return { problems: [], lines: [
      `The pending migrations could not be read (${error.message}).`,
      'After the approval they are listed again before anything changes.',
    ] };
  }
  const plan = planMigrations(files, applied);
  const problems = planProblems(plan);
  return { problems, lines: [
    plan.pending.length ? `Migrations that will run (${plan.pending.length}):` : 'No pending migrations.',
    ...plan.pending.map((file) => `- ${file.version}`),
    'Functions and access rules are brought up to date when they changed.',
    ...problems.map((problem) => `STOP: ${problem}`),
  ] };
}

/** Runs a program with its output kept out of the log. */
function quiet(command, args, { env = process.env, input, output } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: [input === undefined ? 'ignore' : 'pipe', output ? 'pipe' : 'ignore', 'ignore'] });
    const written = output ? pipeline(child.stdout, createWriteStream(output, { mode: 0o600 })) : Promise.resolve();
    const fail = (what) => reject(new ReleaseError(`${command} ${what}`));
    child.on('error', () => fail('could not start'));
    child.on('close', (code) => written.then(() => (code === 0 ? resolve() : fail(`ended with code ${code}`)), () => fail('could not write its file')));
    if (input !== undefined) child.stdin.on('error', () => {}).end(input);
  });
}

/** The CLI's own pg_dump script (which schemas belong to a backup), without running it. */
function dumpScript(url, flags) {
  return new Promise((resolve, reject) => {
    execFile('supabase', ['db', 'dump', '--dry-run', '--db-url', url, ...flags], { maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => (
      error || !stdout.includes('pg_dump') ? reject(new ReleaseError('supabase db dump --dry-run failed')) : resolve(stdout)));
  });
}

/** What makes the three files a backup: none empty, and the data has the tables that must be there. */
export async function checkDump(directory) {
  for (const name of Object.keys(DUMPS)) {
    if (statSync(path.join(directory, `${name}.sql`)).size === 0) throw new ReleaseError(`the dump is not complete: ${name}.sql is empty`);
  }
  const missing = new Set(DATA_MUST_HAVE);
  const lines = readline.createInterface({ input: createReadStream(path.join(directory, 'data.sql')), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('COPY ')) continue;
    for (const table of missing) if (line.startsWith(`COPY ${table} `)) missing.delete(table);
  }
  if (missing.size) throw new ReleaseError(`the dump is not complete: no ${[...missing].join(', ')}`);
}

async function md5Of(file) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function uploadDump(env, file, { fetchImpl = fetch } = {}) {
  const { size } = statSync(file);
  const md5 = await md5Of(file);
  const { key, upload_url: url, content_type: type } = await callApi(env, { action: 'start' }, { fetchImpl });
  let response;
  try {
    response = await fetchImpl(url, { method: 'PUT', headers: { 'content-type': type }, body: await openAsBlob(file), signal: AbortSignal.timeout(14 * 60 * 1000) });
  } catch {
    throw new ReleaseError('the upload did not finish');
  }
  if (!response.ok) throw new ReleaseError(`the upload answered ${response.status}`);
  const { verified, deleted } = await callApi(env, { action: 'finish', key, size, md5 }, { fetchImpl });
  if (verified !== true) throw new ReleaseError('the uploaded file was not verified');
  return { size, deleted };
}

/** An age recipient: the short one, or the long post-quantum one, the default since age 1.4. Never a private key. */
export const isPublicKey = (text) => /^age1([0-9a-z]{58}|pq1[0-9a-z]{1900,2000})$/.test(text);

async function backup(env, log) {
  need(env, 'APP_API_BASE_URL', 'BACKUP_SERVICE_KEY', 'MIGRATION_DATABASE_URL', 'BACKUP_PUBLIC_KEY');
  if (!isPublicKey(env.BACKUP_PUBLIC_KEY.trim())) throw new ReleaseError('BACKUP_PUBLIC_KEY is not an age public key ("age1...")');
  // The same checks as a migration: the session pooler, and a certificate unless the server is on this machine.
  const { connectionString, ssl } = connectionConfig(env);
  const directory = mkdtempSync(path.join(tmpdir(), 'reinex-release-'));
  try {
    const files = path.join(directory, 'dump');
    writeFileSync(path.join(directory, 'ca.pem'), ssl ? ssl.ca : '');
    mkdirSync(files);
    const tls = ssl ? ['-e', 'PGSSLMODE=verify-full', '-e', 'PGSSLROOTCERT=/ca.pem', '-v', `${path.join(directory, 'ca.pem')}:/ca.pem:ro`] : [];
    for (const [name, flags] of Object.entries(DUMPS)) {
      await quiet('docker', ['run', '--rm', '-i', '--network', 'host', ...tls, '--entrypoint', 'bash', POSTGRES_IMAGE, '-s'], {
        input: await dumpScript(connectionString, flags), output: path.join(files, `${name}.sql`),
      });
      log(`dumped ${name}: ${statSync(path.join(files, `${name}.sql`)).size} bytes`);
    }
    await checkDump(files);
    const archive = path.join(directory, 'dump.tar.gz');
    await quiet('tar', ['-czf', archive, '-C', files, ...Object.keys(DUMPS).map((name) => `${name}.sql`)]);
    await quiet('age', ['-r', env.BACKUP_PUBLIC_KEY.trim(), '-o', `${archive}.age`, archive]);
    const { size, deleted } = await uploadDump(env, `${archive}.age`);
    log(`backup verified: ${size} bytes, encrypted; ${deleted} old ones deleted`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Waits for the new version to answer. An overdue nightly backup does not make a release bad. */
export async function waitUntilReady(env, { fetchImpl = fetch, attempts = 12, pause = 10 * 1000, log = console.log } = {}) {
  need(env, 'APP_API_BASE_URL');
  let last = 'no answer';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`${env.APP_API_BASE_URL.replace(/\/+$/, '')}/api/health/ready`, { signal: AbortSignal.timeout(30 * 1000) });
      const code = String((await response.json())?.message ?? '');
      last = /^[a-z_]{1,40}$/.test(code) ? code : `HTTP status ${response.status}`;
    } catch {
      last = 'no answer';
    }
    if (last === 'ready' || last === 'backup_overdue') {
      log(`the site answers: ${last}`);
      return last;
    }
    if (attempt < attempts) await new Promise((resolve) => { setTimeout(resolve, pause); });
  }
  throw new ReleaseError(`the site is not ready: ${last}`);
}

async function main([command], env) {
  if (command === 'plan') {
    const { lines, problems } = await describePlan(env);
    console.log(lines.join('\n'));
    if (problems.length) throw new ReleaseError('the database and this version do not fit');
  } else if (command === 'backup') await backup(env, console.log);
  else if (command === 'ready') await waitUntilReady(env);
  else throw new ReleaseError('usage: node scripts/release-database.js plan | backup | ready');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch((error) => {
    const safe = error instanceof ReleaseError || error?.name === 'MigrationError' || error?.exitCode ? error.message : `unexpected failure (${error?.code || error?.name || 'error'})`;
    console.error(`release: ${safe}`);
    process.exitCode = 1;
  });
}
