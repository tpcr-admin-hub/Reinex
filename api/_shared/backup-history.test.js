/* eslint-env node */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendBackupHistory,
  buildBeforeRestoreFilename,
  findLatestCompletedBackup,
  isManagedBackupFilename,
  selectExpiredOrgBackups,
  selectExpiredPurgedOrgBackups,
  summarizeBackupHistory,
} from './backup-history.js';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG_ID = '22222222-2222-2222-2222-222222222222';

test('findLatestCompletedBackup only accepts completed managed backup files for the target org', () => {
  const now = new Date('2026-05-14T10:00:00.000Z').getTime();
  const history = [
    {
      type: 'backup',
      status: 'completed',
      timestamp: '2026-05-14T09:00:00.000Z',
      filename: `backups/${OTHER_ORG_ID}/2026-05-14.enc`,
    },
    {
      type: 'local_export',
      status: 'completed',
      timestamp: '2026-05-14T09:30:00.000Z',
      filename: `backups/${ORG_ID}/2026-05-14.enc`,
    },
    {
      type: 'backup',
      status: 'failed',
      timestamp: '2026-05-14T09:45:00.000Z',
      filename: `backups/${ORG_ID}/2026-05-14.enc`,
    },
    {
      type: 'backup',
      status: 'completed',
      timestamp: '2026-05-14T08:00:00.000Z',
      filename: `backups/${ORG_ID}/2026-05-14.enc`,
    },
  ];

  const result = findLatestCompletedBackup(history, {
    orgId: ORG_ID,
    now,
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  });

  assert.equal(result.completed.length, 1);
  assert.equal(result.recent?.filename, `backups/${ORG_ID}/2026-05-14.enc`);
});

test('findLatestCompletedBackup distinguishes old history from recent restorable history', () => {
  const result = findLatestCompletedBackup([
    {
      type: 'backup',
      status: 'completed',
      timestamp: '2026-03-01T08:00:00.000Z',
      filename: `backups/${ORG_ID}/2026-03-01.enc`,
    },
  ], {
    orgId: ORG_ID,
    now: new Date('2026-05-14T10:00:00.000Z').getTime(),
    maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  });

  assert.equal(result.latest?.filename, `backups/${ORG_ID}/2026-03-01.enc`);
  assert.equal(result.recent, null);
});

test('isManagedBackupFilename enforces the managed encrypted backup path format', () => {
  assert.equal(isManagedBackupFilename(`backups/${ORG_ID}/2026-05-14.enc`, ORG_ID), true);
  assert.equal(isManagedBackupFilename(`exports/${ORG_ID}/2026-05-14.enc`, ORG_ID), false);
  assert.equal(isManagedBackupFilename(`backups/${ORG_ID}/2026-05-14.json`, ORG_ID), false);
  assert.equal(isManagedBackupFilename(`backups/${OTHER_ORG_ID}/2026-05-14.enc`, ORG_ID), false);
});

test('summarizeBackupHistory normalizes timestamp-compatible entries for admin display', () => {
  const summary = summarizeBackupHistory([
    {
      type: 'backup',
      status: 'completed',
      created_at: '2026-05-14T08:00:00.000Z',
      filename: `backups/${ORG_ID}/2026-05-14.enc`,
    },
  ]);

  assert.equal(summary.count, 1);
  assert.equal(summary.latest.timestamp, '2026-05-14T08:00:00.000Z');
  assert.equal(summary.entries[0].filename, `backups/${ORG_ID}/2026-05-14.enc`);
});

test('appendBackupHistory appends through organizations.backup_history and trims old rows', async () => {
  const calls = [];
  const existingHistory = Array.from({ length: 100 }, (_, index) => ({
    type: 'backup',
    status: 'completed',
    timestamp: `2026-05-${String(index + 1).padStart(2, '0')}T08:00:00.000Z`,
    filename: `backups/${ORG_ID}/2026-05-${String(index + 1).padStart(2, '0')}.enc`,
  }));

  const supabase = {
    from(table) {
      calls.push(['from', table]);
      return {
        select(columns) {
          calls.push(['select', columns]);
          return {
            eq(column, value) {
              calls.push(['eq', column, value]);
              return {
                async maybeSingle() {
                  return { data: { backup_history: existingHistory }, error: null };
                },
              };
            },
          };
        },
        update(payload) {
          calls.push(['update', payload]);
          return {
            eq(column, value) {
              calls.push(['update-eq', column, value]);
              return { error: null };
            },
          };
        },
      };
    },
  };

  const nextEntry = {
    type: 'backup',
    status: 'completed',
    timestamp: '2026-06-01T08:00:00.000Z',
    filename: `backups/${ORG_ID}/2026-06-01.enc`,
  };

  const updated = await appendBackupHistory(supabase, ORG_ID, nextEntry);
  assert.equal(updated.length, 100);
  assert.deepEqual(updated.at(-1), nextEntry);

  const updateCall = calls.find((call) => call[0] === 'update');
  assert.equal(updateCall[1].backup_history.length, 100);
  assert.deepEqual(updateCall[1].backup_history.at(-1), nextEntry);
});

test('a history that cannot be read is never replaced', async () => {
  for (const answer of [{ data: null, error: { message: 'no answer' } }, { data: null, error: null }]) {
    let updates = 0;
    const supabase = {
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => answer }) }),
        update: () => { updates += 1; return { eq: async () => ({ error: null }) }; },
      }),
    };
    await assert.rejects(appendBackupHistory(supabase, ORG_ID, { type: 'backup' }));
    assert.equal(updates, 0);
  }
});

const fileOf = (date, orgId = ORG_ID) => ({ key: `backups/${orgId}/${date}.enc` });
const completed = (date) => ({ type: 'backup', status: 'completed', timestamp: `${date}T02:00:00Z`, filename: fileOf(date).key });

test('a live org keeps 14 days of backups and always its 3 newest good ones', () => {
  const now = Date.parse('2026-12-31T03:00:00Z');
  const expired = (dates, goodDates, verified = '2026-12-31') => selectExpiredOrgBackups({
    files: dates.map((date) => fileOf(date)), history: goodDates.map(completed), orgId: ORG_ID, verifiedKey: fileOf(verified).key, now,
  });
  const recent = ['2026-12-31', '2026-12-30', '2026-12-29'];

  assert.deepEqual(expired([...recent, '2026-12-17', '2026-12-16'], [...recent, '2026-12-17', '2026-12-16']), [fileOf('2026-12-16').key]);
  // After a month of failed runs: the two newest good files stay beside the new one, the older go.
  assert.deepEqual(
    expired(['2026-12-31', '2026-11-30', '2026-11-29', '2026-11-28'], ['2026-11-30', '2026-11-29', '2026-11-28']),
    [fileOf('2026-11-28').key],
  );
  // A file the history does not call good does not take the place of one it does.
  assert.deepEqual(
    expired(['2026-12-31', '2026-11-30', '2026-11-29', '2026-11-28'], ['2026-11-29', '2026-11-28']),
    [fileOf('2026-11-30').key],
  );
});

test('nothing is deleted without a verified backup of this run, and never another org\'s file or an unknown one', () => {
  const now = Date.parse('2026-12-31T03:00:00Z');
  const old = ['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-04'].map((date) => fileOf(date));
  assert.deepEqual(selectExpiredOrgBackups({ files: old, history: [], orgId: ORG_ID, verifiedKey: fileOf('2026-12-31').key, now }), []);
  const others = [fileOf('2026-12-31'), fileOf('2020-01-01', OTHER_ORG_ID), { key: 'backups/notes.txt' }, { key: `managed/${ORG_ID}/2020-01-01.enc` }];
  assert.deepEqual(selectExpiredOrgBackups({ files: others, history: [], orgId: ORG_ID, verifiedKey: fileOf('2026-12-31').key, now }), []);
});

test('the copy a restore takes first is a backup file, expires after 14 days and is not one of the 3 kept', () => {
  const now = Date.parse('2026-12-31T03:00:00Z');
  const key = buildBeforeRestoreFilename(ORG_ID, new Date('2026-12-10T08:09:10Z'));
  assert.equal(key, `backups/${ORG_ID}/2026-12-10-08-09-10-before-restore.enc`);
  assert.equal(isManagedBackupFilename(key, ORG_ID), true);
  assert.deepEqual(selectExpiredOrgBackups({
    files: [{ key }, fileOf('2026-12-31'), fileOf('2026-12-01')],
    history: [{ ...completed('2026-12-10'), filename: key }, completed('2026-12-01')],
    orgId: ORG_ID, verifiedKey: fileOf('2026-12-31').key, now,
  }), [key]);
});

test('the last backups of a purged org go 30 days after the purge; a live or unknown org\'s files are not touched', () => {
  const now = Date.parse('2026-12-31T03:00:00Z');
  const files = [fileOf('2026-11-28'), fileOf('2020-01-01', OTHER_ORG_ID)];
  const expired = (purgedAt) => selectExpiredPurgedOrgBackups({ files, now, purgedAtByOrg: new Map([[ORG_ID, purgedAt]]) });
  assert.deepEqual(expired('2026-12-10T08:00:00Z'), []);
  assert.deepEqual(expired('2026-12-01T03:00:00Z'), [fileOf('2026-11-28').key]);
});
