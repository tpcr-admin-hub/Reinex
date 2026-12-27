import { changedFields } from '../../../lib/changed-fields.js';
import { normalizePreferredTimeRangeToGrid } from '../../../lib/time-grid.js';

export function resolveEntryPerson(entry) {
  return entry?.client_profile || entry?.student || null;
}

export function buildStudentName(student) {
  if (!student) return '';
  const name = [student.first_name, student.middle_name, student.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return name || 'ללא שם';
}

export function buildStudentOption(student) {
  const name = buildStudentName(student);
  if (student?.identity_number) {
    return `${name} • ${student.identity_number}`;
  }
  return name;
}

function buildPreferredTimesMap(preferredTimes) {
  const map = {};
  if (!Array.isArray(preferredTimes)) {
    return map;
  }
  preferredTimes.forEach((entry) => {
    const day = Number(entry?.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      return;
    }
    const ranges = Array.isArray(entry?.ranges) ? entry.ranges : [];
    const normalizedRanges = ranges
      .map((range) => normalizePreferredTimeRangeToGrid(range) || {
        start: typeof range?.start === 'string' ? range.start : '',
        end: typeof range?.end === 'string' ? range.end : '',
      })
      .filter((range) => range.start || range.end);
    if (normalizedRanges.length) {
      map[day] = normalizedRanges;
    }
  });
  return map;
}

function serializePreferredTimes(preferredTimesByDay) {
  if (!preferredTimesByDay || typeof preferredTimesByDay !== 'object') {
    return [];
  }

  return Object.entries(preferredTimesByDay)
    .map(([dayKey, ranges]) => {
      const day = Number(dayKey);
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        return null;
      }
      const normalizedRanges = Array.isArray(ranges)
        ? ranges
            .map((range) => normalizePreferredTimeRangeToGrid(range))
            .filter(Boolean)
        : [];
      if (!normalizedRanges.length) {
        return null;
      }
      return { day, ranges: normalizedRanges };
    })
    .filter(Boolean);
}

export function buildEntryForm(entry, studentMap) {
  const profileOption = entry?.client_profile_id && studentMap?.get(entry.client_profile_id)
    ? studentMap.get(entry.client_profile_id)
    : buildStudentOption(resolveEntryPerson(entry));

  return {
    id: entry?.id || '',
    clientProfileId: entry?.client_profile_id || entry?.student?.client_profile_id || '',
    studentId: entry?.student_id || '',
    studentSearch: profileOption || '',
    serviceId: entry?.desired_service_id || '',
    preferredDays: Array.isArray(entry?.preferred_days) ? entry.preferred_days : [],
    preferredTimesByDay: buildPreferredTimesMap(entry?.preferred_times),
    priorityFlag: Boolean(entry?.priority_flag),
    seeksRegularSlot: entry?.seeks_regular_slot !== false,
    acceptsOneOff: Boolean(entry?.accepts_one_off),
    // Days and hours of their own for single lessons; without them, those of the regular place.
    oneOffOwnTimes: Array.isArray(entry?.one_off_days),
    oneOffDays: Array.isArray(entry?.one_off_days) ? entry.one_off_days : [],
    oneOffTimesByDay: buildPreferredTimesMap(entry?.one_off_times),
    notes: entry?.notes || '',
    status: entry?.status || 'open',
  };
}

/** Whoever wants only single lessons has one set of days, so other days are asked only beside a regular place. */
export function hasOwnOneOffTimes(form) {
  return Boolean(form.seeksRegularSlot && form.acceptsOneOff && form.oneOffOwnTimes);
}

/** The form's values in the shape the API takes. */
export function entryFormToBody(form) {
  const preferredTimes = serializePreferredTimes(form.preferredTimesByDay);
  const ownTimes = hasOwnOneOffTimes(form);
  const oneOffTimes = ownTimes ? serializePreferredTimes(form.oneOffTimesByDay) : [];
  return {
    client_profile_id: form.clientProfileId || null,
    student_id: form.studentId || null,
    desired_service_id: form.serviceId || null,
    preferred_days: form.preferredDays.length ? form.preferredDays : null,
    preferred_times: preferredTimes.length ? preferredTimes : null,
    priority_flag: form.priorityFlag,
    seeks_regular_slot: form.seeksRegularSlot,
    accepts_one_off: form.acceptsOneOff,
    one_off_days: ownTimes ? form.oneOffDays : null,
    one_off_times: oneOffTimes.length ? oneOffTimes : null,
    notes: form.notes.trim() || null,
    status: form.status,
  };
}

/**
 * The edit's request: only the fields that differ from the entry the form was opened with, and
 * `expected`, their loaded values. An old open form must not reopen an entry a colleague closed.
 */
export function entryFormChanges(form, loadedEntry) {
  return changedFields(entryFormToBody(buildEntryForm(loadedEntry)), entryFormToBody(form), loadedEntry);
}
