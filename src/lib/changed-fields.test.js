import test from 'node:test';
import assert from 'node:assert/strict';
import { changedFields, rebaseForm, sameValue } from './changed-fields.js';

test('only a changed field is sent, with the value it had when the form opened', () => {
  const loaded = { name: 'רכיבה', is_active: true, color: null };
  const before = { name: 'רכיבה', is_active: true, color: '#3b82f6' };
  assert.deepEqual(changedFields(before, { ...before, name: 'רכיבה טיפולית' }, loaded), {
    changes: { name: 'רכיבה טיפולית' }, expected: { name: 'רכיבה' }, isEmpty: false,
  });
  assert.equal(changedFields(before, { ...before }, loaded).isEmpty, true);
});

test('null and a missing value are the same; the order of object keys does not matter', () => {
  assert.equal(sameValue(null, undefined), true);
  assert.equal(sameValue({ a: 1, b: [2] }, { b: [2], a: 1 }), true);
  assert.equal(sameValue([1, 2], [2, 1]), false);
});

test('after a conflict the typed field stays and the untouched ones take the current values', () => {
  const opened = { notes: 'בוקר', status: 'open' };
  const typed = { notes: 'ערב', status: 'open' };
  const current = { notes: 'צהריים', status: 'closed' };
  assert.deepEqual(rebaseForm(opened, typed, current), { notes: 'ערב', status: 'closed' });
});
