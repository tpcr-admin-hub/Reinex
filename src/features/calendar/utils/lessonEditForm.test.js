import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLessonEditBaseline, isLessonEditDirty, resolveLessonEditVersion } from './lessonEditForm.js';

const opened = {
  id: 'lesson-1',
  version: 3,
  datetime_start: '2026-12-01T08:00:00.000Z',
  instructor_employee_id: 'instructor-1',
  service_id: 'service-1',
  metadata: {},
};

test('the form is dirty only when a value differs from the lesson it was opened on', () => {
  const baseline = buildLessonEditBaseline(opened);
  assert.equal(isLessonEditDirty({ ...baseline, duration_minutes: 45 }, baseline), false);
  assert.equal(isLessonEditDirty({ ...baseline, time: '23:59' }, baseline), true);
});

test('a lesson moved by someone else under the open form is saved on the opened version, so the server refuses', () => {
  const moved = { ...opened, version: 5, datetime_start: '2026-12-01T09:00:00.000Z' };
  assert.equal(resolveLessonEditVersion({ openedInstance: opened, openedVersion: 3, currentInstance: moved, currentVersion: 5 }), 3);
});

test('a change that does not touch these fields does not stop the save', () => {
  const marked = { ...opened, version: 5, participants: [{ participant_status: 'attended' }] };
  assert.equal(resolveLessonEditVersion({ openedInstance: opened, openedVersion: 3, currentInstance: marked, currentVersion: 5 }), 5);
});
