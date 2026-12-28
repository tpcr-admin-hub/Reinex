/**
 * The lesson edit form (date, time, service, instructor, one-time exception) against the lesson it
 * was opened on. No React and no `@/` aliases, so `node:test` can import it.
 */
import { resolveSchedulingOverrideFormState } from './schedulingOverride.js';
import { toLocalDateString } from './localDate.js';

/** The form's values as the lesson holds them. */
export function buildLessonEditBaseline(instance) {
  if (!instance?.datetime_start) return null;
  const start = new Date(instance.datetime_start);
  const override = resolveSchedulingOverrideFormState(instance.metadata?.scheduling_override);
  return {
    instructor_employee_id: instance.instructor_employee_id || '',
    service_id: instance.service_id || '',
    date: toLocalDateString(start),
    time: start.toTimeString().slice(0, 5),
    useSchedulingOverride: override.enabled,
    selectedOverrideReasonCode: override.selectedReasonCode,
    customOverrideReason: override.customReason,
  };
}

export function isLessonEditDirty(form, baseline) {
  return Boolean(form && baseline) && Object.keys(baseline).some((field) => form[field] !== baseline[field]);
}

/**
 * The version an edit is saved on. The typed values stay when the lesson is loaded again under the
 * open form, so when one of these fields was changed meanwhile the save must carry the version the
 * form was opened on: the server refuses it, and the user sees the other change before deciding.
 * A change elsewhere in the lesson (a mark, a report) does not stop the save.
 */
export function resolveLessonEditVersion({ openedInstance, openedVersion, currentInstance, currentVersion }) {
  return isLessonEditDirty(buildLessonEditBaseline(currentInstance), buildLessonEditBaseline(openedInstance))
    ? openedVersion
    : currentVersion;
}
