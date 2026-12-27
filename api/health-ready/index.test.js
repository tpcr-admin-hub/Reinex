import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createHandler } from './handler.js';
import { countOrgsWithoutRecentBackup, evaluateReadiness } from './readiness.js';
import { ENV_CONTRACT } from '../_shared/env-contract.js';
import { EXPECTED_MIGRATIONS } from '../_shared/schema-version.js';

const NOW = Date.parse('2026-12-25T06:00:00Z');
const hoursAgo = (hours) => new Date(NOW - hours * 3600 * 1000).toISOString();
const ORG = '00000000-0000-4000-8000-000000000001';
const backup = (hours, status = 'completed') => ({
  type: 'backup', status, timestamp: hoursAgo(hours), filename: `backups/${ORG}/2026-12-25.enc`,
});
const org = (history, created = hoursAgo(1000)) => ({ id: ORG, created_at: created, backup_history: history });

const VALUES = { url: 'https://example.test', hex64: 'a'.repeat(64), min32: 'x'.repeat(32) };
const env = Object.fromEntries(ENV_CONTRACT.filter((item) => item.need === 'required')
  .map((item) => [item.name, VALUES[item.format] ?? 'secret-value']));

/** Answers a read of each table with the rows or the error given for it. */
function fakeClient(tables) {
  return {
    from(table) {
      const answer = tables[table] instanceof Error ? { data: null, error: tables[table] } : { data: tables[table], error: null };
      const query = Object.assign(Promise.resolve(answer), {});
      for (const method of ['select', 'is', 'gt', 'order', 'limit', 'abortSignal']) query[method] = () => query;
      return query;
    },
  };
}
const versions = EXPECTED_MIGRATIONS.map((version) => ({ version }));
const evaluate = (tables, settings = env, auth = { mailer_autoconfirm: false }) => evaluateReadiness({
  env: settings, client: fakeClient(tables), now: NOW, readAuthSettings: async () => auth,
});

describe('readiness', () => {
  it('is ready with every setting, every migration and a recent backup of each org', async () => {
    assert.deepEqual(await evaluate({ schema_migrations: versions, organizations: [org([backup(20)])] }), { ready: true, code: 'ready' });
  });

  it('names what is wrong in the detail, never a value', async () => {
    const { BACKUP_ENCRYPTION_KEY: _removed, ...settings } = { ...env, BACKUP_SERVICE_KEY: 'too-short' };
    const result = await evaluate({}, settings);
    assert.equal(result.code, 'settings_incomplete');
    assert.equal(result.detail, 'missing: BACKUP_ENCRYPTION_KEY; wrong format: BACKUP_SERVICE_KEY');
  });

  it('needs the sign-in service to confirm e-mail addresses', async () => {
    const result = await evaluate({ schema_migrations: versions, organizations: [] }, env, { mailer_autoconfirm: true });
    assert.equal(result.code, 'settings_incomplete');
  });

  it('sees a database that does not answer, a missing migration and an old backup', async () => {
    assert.equal((await evaluate({ schema_migrations: new Error('down') })).code, 'database_unavailable');
    const behind = await evaluate({ schema_migrations: versions.slice(0, -1), organizations: [] });
    assert.deepEqual([behind.code, behind.detail], ['schema_behind', `not applied: ${EXPECTED_MIGRATIONS.at(-1)}`]);
    assert.equal((await evaluate({ schema_migrations: versions, organizations: [org([backup(27)])] })).code, 'backup_overdue');
  });

  it('a failed backup does not count, and a new org has 26 hours to get its first', () => {
    assert.equal(countOrgsWithoutRecentBackup([org([backup(1, 'failed')])], NOW), 1);
    assert.equal(countOrgsWithoutRecentBackup([org([], hoursAgo(25)), org([backup(30), backup(6)])], NOW), 0);
  });
});

describe('GET /api/health/ready', () => {
  async function call(handler) {
    const errors = [];
    const context = { env: {}, log: { error: (...args) => errors.push(args) } };
    await handler(context, { method: 'GET', headers: {}, url: 'https://example.test/api/health/ready' });
    const { body } = context.res;
    return { status: context.res.status, body: typeof body === 'string' ? JSON.parse(body) : body, errors };
  }

  it('answers with one generic code and keeps the detail out of the answer', async () => {
    const ready = await call(createHandler({ evaluate: async () => ({ ready: true, code: 'ready' }) }));
    assert.deepEqual([ready.status, ready.body], [200, { message: 'ready' }]);
    const failed = await call(createHandler({ evaluate: async () => ({ ready: false, code: 'settings_incomplete', detail: 'missing: SECRET_NAME' }) }));
    assert.deepEqual([failed.status, failed.body], [503, { message: 'settings_incomplete' }]);
    assert.match(JSON.stringify(failed.errors), /SECRET_NAME/, 'the operational log has the detail');
  });

  it('checks once for simultaneous and repeated calls, and again after a minute', async () => {
    let checks = 0;
    let now = 0;
    const handler = createHandler({ clock: () => now, evaluate: async () => { checks += 1; return { ready: checks < 2, code: 'x_code' }; } });
    assert.deepEqual((await Promise.all([call(handler), call(handler), call(handler)])).map((answer) => answer.status), [200, 200, 200]);
    now = 59_000;
    await call(handler);
    assert.equal(checks, 1);
    now = 60_000;
    assert.equal((await call(handler)).status, 503);
    assert.equal(checks, 2);
  });
});
