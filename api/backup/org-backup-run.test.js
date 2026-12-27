/* eslint-env node */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pagedTablesClient } from '../../tests/support/paged-tables-client.js';
import { EXPORT_TABLES } from '../_shared/backup-utils.js';
import { buildBackupFilename } from '../_shared/backup-history.js';
import { backupOrg, backupOrgGroup } from './org-backup-run.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ENV = { BACKUP_ENCRYPTION_KEY: 'ab'.repeat(32) };
const OLD_KEYS = ['01', '02', '03', '04', '05'].map((day) => `backups/${ORG}/2020-01-${day}.enc`);

function harness({ failingTables = [], historyReadError = null } = {}) {
  const reader = pagedTablesClient(Object.fromEntries(EXPORT_TABLES.map((table) => [table, []])), { failing: failingTables });
  const org = {
    backup_history: OLD_KEYS.map((filename) => ({ type: 'backup', status: 'completed', timestamp: '2020-01-01T00:00:00Z', filename })),
  };
  const files = new Map(OLD_KEYS.map((key) => [key, Buffer.from('old')]));
  const supabase = {
    rpc: reader.rpc,
    from(table) {
      if (table === 'organizations') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: historyReadError ? null : org, error: historyReadError }) }) }),
          update: (values) => ({ eq: async () => { Object.assign(org, values); return { error: null }; } }),
        };
      }
      if (table === 'audit_log') {
        return { insert: () => ({ select: () => ({ single: async () => ({ data: { id: '1' }, error: null }) }) }) };
      }
      return reader.from(table);
    },
  };
  const storageDriver = {
    upload: async (key, content) => { files.set(key, content); },
    getFile: async (key) => files.get(key),
    listByPrefix: async (prefix) => [...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
    delete: async (key) => { files.delete(key); },
  };
  return { org, files, run: () => backupOrg({ supabase, storageDriver, env: ENV, orgId: ORG }) };
}

test('a good backup is recorded and then the old files go, except the newest good ones', async () => {
  const { org, files, run } = harness();
  assert.deepEqual(await run(), { succeeded: true, errors: [] });
  assert.equal(org.backup_history.at(-1).status, 'completed');
  assert.deepEqual([...files.keys()].sort(), [OLD_KEYS[3], OLD_KEYS[4], buildBackupFilename(ORG)]);
});

test('a table that cannot be read is a failed backup: nothing completed is recorded and no old file is deleted', async () => {
  const { org, files, run } = harness({ failingTables: ['ledger_transactions'] });
  const result = await run();
  assert.equal(result.succeeded, false);
  assert.match(result.errors[0].message, /ledger_transactions/);
  assert.equal(org.backup_history.at(-1).status, 'failed');
  assert.deepEqual([...files.keys()], OLD_KEYS);
});

test('a history that cannot be read is a failed backup, and the stored history and the files stay', async () => {
  const { org, files, run } = harness({ historyReadError: { message: 'no answer' } });
  assert.equal((await run()).succeeded, false);
  assert.equal(org.backup_history.length, OLD_KEYS.length);
  assert.ok(OLD_KEYS.every((key) => files.has(key)));
});

test('a group stops at the time budget and says where to continue; a failed org does not stop the others', async () => {
  let clock = 0;
  const runOne = async (orgId) => {
    clock += 10;
    return orgId === 'b' ? { succeeded: false, errors: [{ org_id: 'b' }, { stage: 'history' }] } : { succeeded: true, errors: [] };
  };
  const options = { budgetMs: 30, now: () => clock };
  const first = await backupOrgGroup(['a', 'b', 'c', 'd'], runOne, options);
  assert.deepEqual([first.succeeded, first.failed, first.next], [2, 1, 'c']);
  const second = await backupOrgGroup(['d'], runOne, options);
  assert.deepEqual([second.succeeded, second.failed, second.next], [1, 0, null]);
  const slow = await backupOrgGroup(['a', 'c'], runOne, { budgetMs: 0, now: () => clock });
  assert.deepEqual([slow.succeeded, slow.next], [1, 'a'], 'at least one org per request');
});
