import test from 'node:test';
import assert from 'node:assert/strict';
import { findNextLesson } from './next-lesson.js';

const now = new Date('2026-12-30T10:00:00Z');
const lesson = (id, day, status = 'scheduled', own = 'scheduled') => ({
  id, status, datetime_start: `2026-12-${day}T12:00:00Z`,
  participants: [{ student_id: 'other', participant_status: 'scheduled' }, { student_id: 'me', participant_status: own }],
});

test('the next lesson is the nearest one ahead', () => {
  assert.equal(findNextLesson([lesson('b', 31), lesson('a', 30), lesson('past', 29)], 'me', now).id, 'a');
});

test('a cancelled lesson, or a lesson the student was cancelled from, is not the next lesson', () => {
  const rows = [lesson('off', 30, 'cancelled'), lesson('me-off', 30, 'scheduled', 'cancelled_student'), lesson('next', 31)];
  assert.equal(findNextLesson(rows, 'me', now).id, 'next');
  assert.equal(findNextLesson(rows.slice(0, 2), 'me', now), null);
});

test('a lesson the others were cancelled from stays the next lesson', () => {
  const row = lesson('a', 31);
  row.participants[0].participant_status = 'cancelled_clinic';
  assert.equal(findNextLesson([row], 'me', now).id, 'a');
});
