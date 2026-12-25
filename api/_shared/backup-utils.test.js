/* eslint-env node */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { numberedRows, pagedTablesClient } from '../../tests/support/paged-tables-client.js';
import {
  BACKUP_FORMAT_VERSION, EXPORT_TABLES, createVerifiedBackup, decryptBackup, exportTenantData, validateBackupManifest,
} from './backup-utils.js';
import { tablePrimaryKey } from './org-table-reader.js';

const ORG = 'org-a';
const ENV = { BACKUP_ENCRYPTION_KEY: 'ab'.repeat(32) };
const SETUP_SQL = readFileSync(new URL('../../database/setup-sql.js', import.meta.url), 'utf8');
const unquote = (name) => name.replace(/"/g, '');

const emptyTables = () => Object.fromEntries(EXPORT_TABLES.map((table) => [table, []]));

test('the shared migration ledger does not block or enter an organization backup', async () => {
  const manifest = await exportTenantData(pagedTablesClient({ ...emptyTables(), schema_migrations: [] }), ORG);
  assert.deepEqual(Object.keys(manifest.tables), EXPORT_TABLES);
  assert.equal(Object.hasOwn(manifest.tables, 'schema_migrations'), false);
});

test('an unclassified table still blocks backup', async () => {
  const client = pagedTablesClient({ ...emptyTables(), new_tenant_table: [] });
  await assert.rejects(exportTenantData(client, ORG), /not included.*new_tenant_table/);
});

test('a backup holds every row of a table over 1000 rows and the count of each table', async () => {
  const manifest = await exportTenantData(
    pagedTablesClient({ ...emptyTables(), lesson_instances: numberedRows(2500, ORG) }), ORG,
  );
  assert.equal(manifest.tables.lesson_instances.length, 2500);
  assert.equal(manifest.metadata.table_counts.lesson_instances, 2500);
  assert.equal(manifest.metadata.total_records, 2500);
  assert.equal(validateBackupManifest(manifest).valid, true);
});

test('one table that cannot be read fails the whole backup, and nothing is uploaded', async () => {
  const uploads = [];
  await assert.rejects(createVerifiedBackup({
    client: pagedTablesClient(emptyTables(), { failing: ['ledger_transactions'] }),
    storageDriver: { upload: async (filename) => { uploads.push(filename); } },
    env: ENV, orgId: ORG, filename: 'backups/org-a/2026-12-25.enc',
  }), /ledger_transactions is broken/);
  assert.deepEqual(uploads, []);
});

test('a backup is completed only when the stored file reads back the same', async () => {
  const files = new Map();
  const storageDriver = {
    upload: async (filename, content) => { files.set(filename, content); },
    getFile: async (filename) => files.get(filename),
  };
  const request = { client: pagedTablesClient(emptyTables()), storageDriver, env: ENV, orgId: ORG, filename: 'f.enc' };
  const entry = await createVerifiedBackup(request);
  assert.equal(entry.status, 'completed');
  assert.equal(entry.verified, true);
  assert.equal((await decryptBackup(files.get('f.enc'), ENV)).org_id, ORG);

  storageDriver.getFile = async (filename) => files.get(filename).subarray(1);
  await assert.rejects(createVerifiedBackup(request), /backup_verification_failed/);
});

test('a listed table the database does not have yet is skipped and named', async () => {
  const liveTables = EXPORT_TABLES.filter((table) => table !== 'hmo_month_closures');
  const manifest = await exportTenantData(pagedTablesClient(emptyTables(), { liveTables, failing: ['hmo_month_closures'] }), ORG);
  assert.deepEqual(manifest.metadata.missing_tables, ['hmo_month_closures']);
  assert.equal(validateBackupManifest(manifest).valid, true);
});

test('every table is restored after the tables it references', () => {
  const owners = [...SETUP_SQL.matchAll(/(?:CREATE TABLE IF NOT EXISTS|ALTER TABLE(?: IF EXISTS)?(?: ONLY)?) public\.("[^"]+"|\w+)/g)];
  const wrong = [];
  let checked = 0;
  for (const match of SETUP_SQL.matchAll(/REFERENCES public\.("[^"]+"|\w+)\s*\(/g)) {
    const from = unquote(owners.filter((owner) => owner.index < match.index).at(-1)[1]);
    const to = unquote(match[1]);
    if (from === to || !EXPORT_TABLES.includes(from) || !EXPORT_TABLES.includes(to)) continue;
    checked += 1;
    if (EXPORT_TABLES.indexOf(from) < EXPORT_TABLES.indexOf(to)) wrong.push(`${from} references ${to}`);
  }
  assert.ok(checked > 50, 'the parser reads the schema');
  assert.deepEqual(wrong, []);
});

test('every exported table has the primary key the backup reads it by', () => {
  for (const table of EXPORT_TABLES) {
    const start = SETUP_SQL.search(new RegExp(`CREATE TABLE IF NOT EXISTS public\\."?${table}"? \\(`));
    assert.ok(start >= 0, `${table} is in setup-sql.js`);
    const body = SETUP_SQL.slice(start, SETUP_SQL.indexOf('\n);', start));
    const key = /PRIMARY KEY \("?(\w+)"?\)/.exec(body)?.[1] ?? /^\s*"?(\w+)"? [^\n]*PRIMARY KEY/m.exec(body)?.[1];
    assert.equal(key, tablePrimaryKey(table), table);
  }
});

test('a backup of another format, or one with missing rows or tables, is refused before anything is written', async () => {
  assert.equal(BACKUP_FORMAT_VERSION, '3.3');
  const manifest = await exportTenantData(pagedTablesClient({ ...emptyTables(), students: numberedRows(2, ORG) }), ORG);
  for (const version of ['2.0', '3.0', '3.2']) {
    assert.deepEqual(validateBackupManifest({ ...manifest, version }), { valid: false, error: 'unsupported_manifest_version' });
  }
  const incomplete = { valid: false, error: 'incomplete_backup' };
  const { students, ...others } = manifest.tables;
  assert.deepEqual(validateBackupManifest({ ...manifest, tables: { ...others, students: students.slice(1) } }), incomplete);
  assert.deepEqual(validateBackupManifest({ ...manifest, tables: others }), incomplete);
  assert.deepEqual(validateBackupManifest({ ...manifest, tables: { ...manifest.tables, old_table: [] } }), incomplete);
});
