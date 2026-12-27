import test from 'node:test';
import assert from 'node:assert/strict';
import { runCalendarLoad } from './calendarLoad.js';
import { finishLoad, INITIAL_LOAD, viewLoad } from '../../../lib/keyed-load.js';

const DAY = 'org:day:2026-12-01';
const lessons = [{ id: 'lesson-1' }];
const failing = async () => { throw new Error('offline'); };

async function run(initial, options) {
  let state = initial;
  const seen = [];
  await runCalendarLoad({
    loadKey: DAY,
    isCurrent: () => true,
    setState: (update) => { state = update(state); seen.push(viewLoad(state, DAY)); },
    ...options,
  });
  return { view: viewLoad(state, DAY), seen };
}

test('a silent refresh that fails keeps the last good lessons on screen and shows no error', async () => {
  const { view, seen } = await run(finishLoad(DAY, lessons), { silent: true, load: failing });
  assert.equal(view.data, lessons);
  assert.equal(view.failed, false);
  assert.deepEqual(seen, []);
});

test('a silent refresh never shows the spinner', async () => {
  const fresh = [{ id: 'lesson-2' }];
  const { view, seen } = await run(finishLoad(DAY, lessons), { silent: true, load: async () => fresh });
  assert.equal(view.data, fresh);
  assert.ok(seen.every((step) => step.loading === false));
});

test('a load the user waits for reports its failure instead of an empty day', async () => {
  const { view, seen } = await run(INITIAL_LOAD, { load: failing });
  assert.equal(seen[0].loading, true);
  assert.equal(view.failed, true);
  assert.equal(view.data, null);
});

test('an answer that a newer load replaced is dropped', async () => {
  const { seen } = await run(finishLoad(DAY, lessons), { silent: true, isCurrent: () => false, load: async () => [] });
  assert.deepEqual(seen, []);
});
