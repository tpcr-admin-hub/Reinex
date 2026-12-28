import test from 'node:test';
import assert from 'node:assert/strict';
import { sameIfEqual } from './same-if-equal.js';

test('the same content keeps the same object, also when it is empty', () => {
  const empty = {};
  assert.equal(sameIfEqual(empty, {}), empty);
  const params = { status: 'active', search: undefined };
  assert.equal(sameIfEqual(params, { status: 'active' }), params);
});

test('changed content gives the new object', () => {
  const next = { status: 'all' };
  assert.equal(sameIfEqual({ status: 'active' }, next), next);
  assert.equal(sameIfEqual(next, {}) === next, false);
});
