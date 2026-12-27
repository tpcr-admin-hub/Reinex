import test from 'node:test';
import assert from 'node:assert/strict';
import { staleFields, whereUnchanged } from './expected-values.js';

test('a field somebody else changed is stale, an unrelated change is not', () => {
  const row = { status: 'closed', notes: 'חדש', priority_flag: false };
  assert.deepEqual(staleFields(row, { status: 'open' }), ['status']);
  assert.deepEqual(staleFields(row, { priority_flag: false }), []);
});

test('null and a missing value are the same, and the key order of an object does not matter', () => {
  assert.deepEqual(staleFields({ notes: null }, { notes: undefined }), []);
  assert.deepEqual(staleFields(
    { preferred_times: [{ day: 1, ranges: [{ start: '08:00', end: '09:00' }] }] },
    { preferred_times: [{ ranges: [{ end: '09:00', start: '08:00' }], day: 1 }] },
  ), []);
  assert.deepEqual(staleFields({ preferred_days: [1, 2] }, { preferred_days: [2, 1] }), ['preferred_days']);
});

test('without expected values nothing is stale', () => {
  assert.deepEqual(staleFields({ status: 'closed' }, undefined), []);
  assert.deepEqual(staleFields({ status: 'closed' }, 'open'), []);
});

test('the update is limited to the simple values that were read', () => {
  const filters = [];
  const query = { eq(...args) { filters.push(['eq', ...args]); return this; }, is(...args) { filters.push(['is', ...args]); return this; } };
  whereUnchanged(query, { status: 'open', student_id: null, preferred_days: [1], notes: 'א'.repeat(201) }, ['status', 'student_id', 'preferred_days', 'notes']);
  assert.deepEqual(filters, [['eq', 'status', 'open'], ['is', 'student_id', null]]);
});
