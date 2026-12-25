import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLessonMoveBody, isVersionConflict } from './lessonMoveRequest.js';

const instance = {
  id: 'lesson-1',
  version: 7,
  status: 'completed',
  duration_minutes: 45,
  service_id: 'service-1',
  metadata: { note: 'x' },
};
const move = {
  orgId: 'org-1',
  instance,
  start: new Date('2026-12-01T08:00:00.000Z'),
  localStart: { dateKey: '2026-12-01', clock: '10:00' },
  instructorId: 'instructor-2',
  override: { enabled: false },
};

test('a move always carries the version the screen loaded', () => {
  assert.equal(buildLessonMoveBody(move).expected_version, 7);
});

test('a move sends the new place only, never the status', () => {
  assert.deepEqual(buildLessonMoveBody(move), {
    org_id: 'org-1',
    id: 'lesson-1',
    datetime_start: '2026-12-01T08:00:00.000Z',
    start_local_date: '2026-12-01',
    start_local_time: '10:00',
    instructor_employee_id: 'instructor-2',
    expected_version: 7,
  });
});

test('a one-time exception is written with the rest of the metadata, and removed when no longer needed', () => {
  const added = buildLessonMoveBody({ ...move, override: { enabled: true, selectedReasonCode: 'custom', customReason: 'בקשת המשפחה' } });
  assert.equal(added.metadata.note, 'x');
  assert.equal(added.metadata.scheduling_override.reason, 'בקשת המשפחה');

  const removed = buildLessonMoveBody({ ...move, instance: { ...instance, metadata: added.metadata } });
  assert.deepEqual(removed.metadata, { note: 'x' });
});

test('only a version conflict counts as "someone changed the lesson"', () => {
  assert.equal(isVersionConflict({ status: 409, data: { code: 'version_conflict' } }), true);
  assert.equal(isVersionConflict({ status: 409, data: { code: 'lesson_overlap' } }), false);
  assert.equal(isVersionConflict(new Error('offline')), false);
});
