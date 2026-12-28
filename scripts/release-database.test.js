/* eslint-env node */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHandler } from '../api/health-ready/handler.js';
import { createReleaseBackup } from '../api/release-backup/handler.js';
import { expiredDumps, isDumpKey, outdatedDumps } from '../api/_shared/database-dumps.js';
import { getStorageDriver } from '../api/cross-platform/storage-drivers/index.js';
import { startLocalS3Server } from '../tests/support/local-s3-server.js';
import { checkDump, describePlan, isPublicKey, uploadDump, waitUntilReady } from './release-database.js';

const env = { APP_API_BASE_URL: 'https://app.example/', BACKUP_SERVICE_KEY: 'k'.repeat(32) };
const files = [{ version: '0001_a', checksum: 'a' }, { version: '0002_b', checksum: 'b' }];
const directory = mkdtempSync(path.join(tmpdir(), 'release-test-'));
after(() => rmSync(directory, { recursive: true, force: true }));

describe('the plan of a release', () => {
  const plan = (status, body) => describePlan(env, { files, fetchImpl: async () => new Response(JSON.stringify(body), { status }) });

  it('names what is pending, and stops when the database and the version do not fit', async () => {
    const pending = await plan(200, { applied: [{ version: '0001_a', checksum: 'a' }] });
    assert.match(pending.lines.join('\n'), /will run \(1\):\n- 0002_b/);
    assert.deepEqual(pending.problems, []);
    assert.equal((await plan(200, { applied: [{ version: '0001_a', checksum: 'other' }] })).problems.length, 1);
  });

  it('a site that does not answer does not stop a release that may repair it', async () => {
    for (const answer of [await plan(404, {}), await plan(200, {}), await describePlan({}, { files })]) {
      assert.deepEqual(answer.problems, []);
      assert.match(answer.lines[0], /could not be read/);
    }
  });
});

describe('the dump', () => {
  const write = (data, { schema = 'create' } = {}) => {
    for (const [name, text] of Object.entries({ roles: 'r', schema, data })) writeFileSync(path.join(directory, `${name}.sql`), text);
  };
  const tables = ['"auth"."users"', '"public"."students"', '"public"."schema_migrations"'].map((name) => `COPY ${name} ("id") FROM stdin;\n1\n\\.\n`);

  it('is complete only with all three files and the tables that must be there', async () => {
    write(tables.join(''));
    await checkDump(directory);
    write(tables.slice(1).join(''));
    await assert.rejects(checkDump(directory), /no "auth"\."users"/);
    write(tables.join(''), { schema: '' });
    await assert.rejects(checkDump(directory), /schema\.sql is empty/);
  });
});

describe('the upload', () => {
  let s3;
  let handler;
  const file = path.join(directory, 'dump.age');
  before(async () => {
    s3 = await startLocalS3Server();
    handler = createReleaseBackup({ storage: () => getStorageDriver('managed', null, s3.env), client: () => null });
    writeFileSync(file, 'encrypted bytes');
  });
  after(() => s3.close());

  const api = async (body, key = env.BACKUP_SERVICE_KEY) => {
    const context = { env, res: null, log: Object.assign(() => {}, { error() {}, warn() {}, info() {} }) };
    await handler(context, { method: 'POST', headers: { 'x-backup-service-key': key }, body });
    return context.res;
  };
  /** The script's own requests: to the endpoint, or to the storage link. */
  const network = (change = (body) => body) => async (url, options) => {
    if (!String(url).startsWith(env.APP_API_BASE_URL)) return fetch(url, { ...options, body: change(options.body) });
    const { status, body } = await api(JSON.parse(options.body), options.headers['x-backup-service-key']);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };

  it('goes through a link for one new file, and is verified', async () => {
    assert.deepEqual(await uploadDump(env, file, { fetchImpl: network() }), { size: 15, deleted: 0 });
    const [key] = s3.files.keys();
    assert.ok(isDumpKey(key), key);
    assert.equal(s3.files.get(key).toString(), 'encrypted bytes');
  });

  it('a file that arrived damaged is refused', async () => {
    await assert.rejects(uploadDump(env, file, { fetchImpl: network(() => 'Encrypted bytes') }), /finish: HTTP status 409/);
  });

  it('the link is not signed for the checksum of an empty file', async () => {
    const { body } = await api({ action: 'start' });
    assert.doesNotMatch(body.upload_url ?? JSON.parse(body).upload_url, /checksum/i);
  });

  it('needs the service key, and deletes nothing for a name outside the dumps', async () => {
    assert.equal((await api({ action: 'start' }, 'wrong')).status, 401);
    assert.equal((await api({ action: 'finish', key: 'backups/x.enc', size: 1, md5: 'a'.repeat(32) })).status, 400);
    assert.equal((await api({ action: 'other' })).status, 400);
  });
});

it('takes both kinds of public key, and refuses a private one', () => {
  assert.ok(isPublicKey(`age1${'q'.repeat(58)}`));
  assert.ok(isPublicKey(`age1pq1${'q'.repeat(1952)}`));
  for (const other of ['', 'age1', `AGE-SECRET-KEY-1${'Q'.repeat(58)}`, `age1${'q'.repeat(58)} x`]) assert.equal(isPublicKey(other), false, other);
});

it('the last three dumps stay, and an older one stays for a week', () => {
  const key = (date) => ({ key: `database-dumps/${date}-10-00-00-0a1b2c3d.tar.gz.age` });
  const now = Date.parse('2027-01-20T12:00:00Z');
  const list = [...['2027-01-01', '2027-01-18', '2027-01-15', '2027-01-19', '2027-01-20'].map(key), { key: 'database-dumps/notes.txt' }];
  assert.deepEqual(expiredDumps(list, key('2027-01-20').key, now), [key('2027-01-01').key]);
  assert.deepEqual(expiredDumps(['2027-01-01', '2027-01-02', '2027-01-03'].map(key), key('2027-01-03').key, now), []);
});

it('the nightly run deletes a dump after 45 days, the last one too, and no other file', () => {
  const key = (date) => ({ key: `database-dumps/${date}-10-00-00-0a1b2c3d.tar.gz.age` });
  const now = Date.parse('2027-03-01T12:00:00Z');
  const list = [key('2027-01-14'), key('2027-01-16'), { key: 'database-dumps/notes.txt' }];
  assert.deepEqual(outdatedDumps(list, now), [key('2027-01-14').key]);
  assert.deepEqual(outdatedDumps([key('2027-01-14')], now), [key('2027-01-14').key]);
});

it('the site is ready when it says so, and an overdue nightly backup does not fail a release', async () => {
  // The answers come from the endpoint itself, so its shape and the script cannot drift apart.
  const answers = (...codes) => ({
    fetchImpl: async () => {
      const code = codes.length > 1 ? codes.shift() : codes[0];
      const context = { env: {}, res: null, log: Object.assign(() => {}, { error() {}, warn() {}, info() {} }) };
      await createHandler({ evaluate: async () => ({ ready: code === 'ready', code, detail: 'test' }) })(context, { method: 'GET', headers: {} });
      return new Response(context.res.body, { status: context.res.status });
    },
    attempts: 3, pause: 1, log() {},
  });
  assert.equal(await waitUntilReady(env, answers('database_unavailable', 'ready')), 'ready');
  assert.equal(await waitUntilReady(env, answers('backup_overdue')), 'backup_overdue');
  await assert.rejects(waitUntilReady(env, answers('schema_behind')), /not ready: schema_behind/);
});
