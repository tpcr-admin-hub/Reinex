import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeNotImported } from './commit-outcome.js';

const rows = (...statuses) => statuses.map((status) => ({ status }));

test('blocked, waiting and failed records are counted as not imported, with the reason', () => {
  assert.deepEqual(summarizeNotImported(rows('committed', 'blocked', 'blocked', 'needs_review', 'failed')), {
    total: 4, failed: 1, text: 'חסומות: 2 · ממתינות לבדיקה: 1 · נכשלו: 1',
  });
});

test('imported records and records a person skipped leave nothing behind', () => {
  assert.deepEqual(summarizeNotImported(rows('committed', 'skipped')), { total: 0, failed: 0, text: '' });
  assert.equal(summarizeNotImported(undefined).total, 0);
});
