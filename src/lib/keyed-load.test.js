import test from 'node:test';
import assert from 'node:assert/strict';
import { failLoad, finishLoad, INITIAL_LOAD, startLoad, viewLoad } from './keyed-load.js';

const november = { totals: { total_amount: 15000 } };

test('before the first answer the screen is loading, not empty', () => {
  assert.deepEqual(viewLoad(INITIAL_LOAD, '2026-11'), { data: null, loading: true, ready: false, failed: false, error: null });
});

test("one month's numbers are never shown under another month", () => {
  const loaded = finishLoad('2026-11', november);
  assert.equal(viewLoad(loaded, '2026-11').data, november);
  // The first render after a month change, before the new load has even started.
  const changed = viewLoad(loaded, '2026-10');
  assert.equal(changed.data, null);
  assert.equal(changed.loading, true);
  assert.equal(startLoad(loaded, '2026-10').data, null);
});

test('a reload of the same month keeps its numbers on screen but not ready to print', () => {
  const view = viewLoad(startLoad(finishLoad('2026-11', november), '2026-11'), '2026-11');
  assert.equal(view.data, november);
  assert.equal(view.loading, true);
  assert.equal(view.ready, false);
});

test('a failed load is unknown: no data, not ready, and the error is kept for its details', () => {
  const error = new Error('boom');
  const view = viewLoad(failLoad('2026-11', error), '2026-11');
  assert.deepEqual(view, { data: null, loading: false, ready: false, failed: true, error });
});

test('a failed load of one month does not mark another month as failed', () => {
  assert.equal(viewLoad(failLoad('2026-11', new Error('boom')), '2026-10').failed, false);
});

test('an answer with no body is not ready to print', () => {
  assert.equal(viewLoad(finishLoad('2026-11', undefined), '2026-11').ready, false);
});
