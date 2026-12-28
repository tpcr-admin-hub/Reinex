import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { checksumOf, connectionConfig, migrationBody, planMigrations, readMigrations, removedTables } from './migrate.js';

const file = (version, checksum = version) => ({ version, checksum, body: '' });
const SECRET = 'S3cret-pass';

describe('migration files', () => {
  it('every file in database/migrations/ can be read, and records its own version', () => {
    const files = readMigrations();
    assert.ok(files.length >= 22);
    for (const { version, body } of files) assert.ok(body.includes(`'${version}'`), version);
  });

  it('the body is what stands between the one BEGIN and the one COMMIT', () => {
    assert.equal(migrationBody('0001_x', '-- why\r\nBEGIN;\r\nSELECT 1;\r\nCOMMIT;\r\n'), 'SELECT 1;');
    const plpgsql = 'BEGIN;\nDO $$\nBEGIN\n  PERFORM 1;\nEND $$;\nCOMMIT;';
    assert.equal(migrationBody('0001_x', plpgsql), 'DO $$\nBEGIN\n  PERFORM 1;\nEND $$;');
    for (const bad of ['SELECT 1;', 'BEGIN;\nCOMMIT;\nBEGIN;\nCOMMIT;', 'SELECT 1;\nBEGIN;\nCOMMIT;', 'COMMIT;\nBEGIN;']) {
      assert.throws(() => migrationBody('0001_x', bad), /0001_x/);
    }
  });

  it('a checksum does not depend on the line endings', () => {
    assert.equal(checksumOf('a\r\nb'), checksumOf('a\nb'));
    assert.notEqual(checksumOf('a\nb'), checksumOf('a\nc'));
  });

  it('a dropped table that the snapshot does not create marks an old schema', () => {
    const removed = removedTables(readMigrations());
    assert.ok(removed.includes('commitments'));
    assert.deepEqual(removedTables([{ body: 'DROP TABLE IF EXISTS public.kept;' }], 'CREATE TABLE IF NOT EXISTS public.kept ('), []);
  });
});

describe('the plan', () => {
  const files = [file('0001_a'), file('0002_b'), file('0003_c')];
  const plan = (rows) => planMigrations(files, rows);
  const versions = (items) => items.map((item) => item.version ?? item);

  it('applied, pending and a file run by hand (no checksum)', () => {
    const result = plan([{ version: '0001_a', checksum: null }]);
    assert.deepEqual(versions(result.pending), ['0002_b', '0003_c']);
    assert.deepEqual([result.unknown, result.changed, result.skipped], [[], [], []]);
  });

  it('reports a changed file, a version this checkout lacks, and a gap', () => {
    const result = plan([{ version: '0001_a', checksum: 'other' }, { version: '0003_c', checksum: '0003_c' }, { version: '0009_z' }]);
    assert.deepEqual(versions(result.changed), ['0001_a']);
    assert.deepEqual(result.unknown, ['0009_z']);
    assert.deepEqual(versions(result.skipped), ['0002_b']);
  });

  it('0030 may run ahead: the files before it are pending, not skipped', () => {
    const ahead = '0030_browser_access_through_api';
    const result = planMigrations([file('0006_a'), file('0007_b'), file(ahead)], [{ version: '0006_a' }, { version: ahead }]);
    assert.deepEqual(versions(result.pending), ['0007_b']);
    assert.deepEqual(result.skipped, []);
  });
});

describe('the connection', () => {
  const remote = `postgresql://postgres.ref:${SECRET}@db.example.test:5432/postgres`;

  it('needs a setting, and refuses the transaction pooler and an unverified server', () => {
    assert.throws(() => connectionConfig({}), /MIGRATION_DATABASE_URL is not set/);
    assert.throws(() => connectionConfig({ MIGRATION_DATABASE_URL: remote.replace('5432', '6543') }), /transaction pooler/);
    assert.throws(() => connectionConfig({ MIGRATION_DATABASE_URL: remote }), /MIGRATION_DATABASE_CA is not set/);
    for (const url of ['not a url', `mysql://u:${SECRET}@h/db`, remote]) {
      assert.throws(() => connectionConfig({ MIGRATION_DATABASE_URL: url }), (error) => error.exitCode === 2 && !error.message.includes(SECRET));
    }
  });

  it('options in the string cannot turn the verification off', () => {
    const config = connectionConfig({ MIGRATION_DATABASE_URL: `${remote}?sslmode=disable&host=other`, MIGRATION_DATABASE_CA: 'PEM' });
    assert.deepEqual(config.ssl, { ca: 'PEM', rejectUnauthorized: true });
    assert.equal(config.connectionString, remote);
    assert.equal(connectionConfig({ MIGRATION_DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/db' }).ssl, false);
  });

  const run = (args, env) => spawnSync(process.execPath, ['scripts/migrate.js', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

  it('the command never prints the connection string', () => {
    const result = run([], { MIGRATION_DATABASE_URL: `postgresql://someone:${SECRET}@127.0.0.1:1/db` });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not connect to the database \(\w+\)/);
    assert.doesNotMatch(result.stdout + result.stderr, /S3cret|someone|127\.0\.0\.1/);
  });

  it('stops without a setting, on a wrong option, and on --verbose in a public log', () => {
    assert.equal(run(['--apply'], {}).status, 2);
    assert.equal(run(['--force'], {}).status, 2);
    assert.match(run(['--apply', '--verbose'], { GITHUB_ACTIONS: 'true' }).stderr, /--verbose is refused/);
  });
});
