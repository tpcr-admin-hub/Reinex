/* eslint-env node */
/**
 * The backup of a release (scripts/release-database.js), from a real database to a file that only the
 * private key opens. Needs the local Supabase stack, Docker, the Supabase CLI and age on Linux, as in CI.
 */
import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createReleaseBackup } from '../../api/release-backup/handler.js';
import { getStorageDriver } from '../../api/cross-platform/storage-drivers/index.js';
import { startLocalS3Server } from '../support/local-s3-server.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { cleanup, seedOrg } from './students-fixture.js';

const directory = mkdtempSync(path.join(tmpdir(), 'release-backup-'));
after(async () => {
  rmSync(directory, { recursive: true, force: true });
  await cleanupTestOrgs(cleanup);
});

it('the whole database is dumped, encrypted and uploaded', { skip: process.platform !== 'linux' && 'runs on Linux, as in CI' }, async () => {
  const org = await seedOrg('release-backup');
  const s3 = await startLocalS3Server();
  const serviceKey = 'k'.repeat(40);
  const handler = createReleaseBackup({ storage: () => getStorageDriver('managed', null, s3.env), client: () => null });
  const api = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const context = { env: { BACKUP_SERVICE_KEY: serviceKey }, res: null, log: Object.assign(() => {}, { error() {}, warn() {}, info() {} }) };
    await handler(context, { method: 'POST', headers: request.headers, body });
    response.writeHead(context.res.status, { 'content-type': 'application/json' });
    response.end(typeof context.res.body === 'string' ? context.res.body : JSON.stringify(context.res.body));
  });
  await new Promise((resolve) => { api.listen(0, '127.0.0.1', resolve); });
  try {
    const identity = path.join(directory, 'key.txt');
    // The longer, post-quantum kind: it needs a recent age, on both sides.
    execFileSync('age-keygen', ['-pq', '-o', identity], { stdio: 'ignore' });
    const recipient = execFileSync('age-keygen', ['-y', identity], { encoding: 'utf8' }).trim();
    const url = process.env.DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
    const { code, output } = await new Promise((resolve) => {
      execFile(process.execPath, ['scripts/release-database.js', 'backup'], {
        env: { ...process.env, APP_API_BASE_URL: `http://127.0.0.1:${api.address().port}`, BACKUP_SERVICE_KEY: serviceKey, MIGRATION_DATABASE_URL: url, BACKUP_PUBLIC_KEY: recipient },
      }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
    });
    assert.equal(code, 0, output);
    assert.match(output, /backup verified: \d+ bytes/);
    for (const secret of [serviceKey, url, 'X-Amz-Signature']) assert.ok(!output.includes(secret));

    const [[, encrypted]] = [...s3.files];
    assert.ok(!encrypted.includes('COPY'), 'nothing readable is stored');
    writeFileSync(path.join(directory, 'dump.age'), encrypted);
    execFileSync('age', ['-d', '-i', identity, '-o', path.join(directory, 'dump.tar.gz'), path.join(directory, 'dump.age')]);
    execFileSync('tar', ['-xzf', path.join(directory, 'dump.tar.gz'), '-C', directory]);
    const read = (name) => readFileSync(path.join(directory, `${name}.sql`), 'utf8');
    assert.match(read('data'), new RegExp(`COPY "public"\\."organizations" [\\s\\S]*${org.orgId}`));
    assert.match(read('schema'), /CREATE TABLE IF NOT EXISTS "public"\."students"/);
    assert.match(read('roles'), /ROLE/);
  } finally {
    await new Promise((resolve) => { api.close(resolve); });
    await s3.close();
  }
});
