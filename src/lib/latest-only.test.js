import test from 'node:test';
import assert from 'node:assert/strict';
import { createLatestOnly } from './latest-only.js';

test('only the newest request is current, whatever order the answers arrive in', () => {
  const latest = createLatestOnly();
  const first = latest.begin();
  assert.equal(first(), true);
  const second = latest.begin();
  assert.equal(first(), false);
  assert.equal(second(), true);
});

test('cancel leaves no request current', () => {
  const latest = createLatestOnly();
  const isCurrent = latest.begin();
  latest.cancel();
  assert.equal(isCurrent(), false);
});
