import assert from 'node:assert/strict';
import { test } from 'node:test';

import { participantsStillIn } from './participantDisplay.js';

const row = (id, participant_status) => ({ id, participant_status });
const ids = (rows) => participantsStillIn(rows).map((entry) => entry.id);

test('a cancelled participant is not counted in the lesson, an absent one is', () => {
  assert.deepEqual(ids([row('a', 'cancelled_clinic'), row('b', 'scheduled'), row('c', 'cancelled_student'), row('d', 'no_show')]), ['b', 'd']);
});

test('a lesson everyone cancelled keeps its names', () => {
  assert.deepEqual(ids([row('a', 'cancelled_clinic'), row('b', 'cancelled_student')]), ['a', 'b']);
  assert.deepEqual(ids(null), []);
});
