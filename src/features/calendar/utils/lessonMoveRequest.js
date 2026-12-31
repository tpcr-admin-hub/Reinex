/**
 * The body of moving a lesson by dragging it (PUT calendar/instances), for the preview and for the
 * save. No React and no `@/` aliases, so `node:test` can import it.
 *
 * - `localStart` is the farm's wall time it was dropped on ({ dateKey, clock }).
 * - `expected_version` always goes along: without it the server saves over a change made meanwhile.
 * - The lesson's status is not sent: a move does not change it, and a save with status "completed"
 *   takes the server's completion path, which does not write the new time.
 * - `metadata` goes along only when the move adds or removes the one-time exception.
 */
import { lessonLocalStartFields } from '../../../lib/clock-change.js';
import { localDateTimeToUtc } from '../../../lib/local-time.js';
import { buildSchedulingOverrideMetadata } from './lessonDialogModel.js';

export function buildLessonMoveBody({ orgId, instance, localStart, instructorId, override }) {
  const body = {
    org_id: orgId,
    id: instance.id,
    datetime_start: localDateTimeToUtc(localStart.dateKey, localStart.clock),
    ...lessonLocalStartFields(localStart.dateKey, localStart.clock),
    instructor_employee_id: instructorId,
    expected_version: instance.version,
  };
  if (override.enabled || instance.metadata?.scheduling_override) {
    body.metadata = buildSchedulingOverrideMetadata(instance.metadata, override);
  }
  return body;
}

/** Someone changed the lesson since this screen loaded it (`respondWithVersionConflict`). */
export function isVersionConflict(error) {
  return error?.status === 409 && error?.data?.code === 'version_conflict';
}
