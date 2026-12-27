/* eslint-env node */
import { normalizeString } from './org-bff.js';
import { addDays, enumerateDateKeys, localDateKey, localTime, todayKey, weekdayOfDateKey } from './local-time.js';
import { dayTokenForJsDay, normalizeDayToken } from './day-of-week.js';
import { getAvailabilityWindowsForDay, timeToMinutes } from './instructor-availability.js';
import { ceilMinutesToGrid, normalizePreferredTimesToGrid, parseClockTimeToMinutes } from './time-grid.js';
import { formatWaitingListMatchTime, GRID_STEP_MINUTES } from './waiting-list-matching.js';

/**
 * Who may be offered a single lesson in the free places of the calendar.
 *
 * A place is a stretch in which an instructor is available and has nothing (`free`), or an open seat in a
 * lesson that takes place (`seat`). A waiting list entry with accepts_one_off fits it when the instructor
 * teaches the service, the whole lesson is inside hours the person gave for that day, and they have no
 * other lesson that day. A day with no hours means any hour of it; no days at all means nothing was given,
 * and is not "any time". Nothing here is stored: the answer follows the calendar.
 */

const DAY_MINUTES = 24 * 60;
/** Entries with these statuses may get offers: someone who has a regular place may still want more. */
export const ONE_OFF_ENTRY_STATUSES = Object.freeze(['new', 'open', 'matched']);
const PRESENT = new Set(['scheduled', 'attended']);

const token = (dateKey) => dayTokenForJsDay(weekdayOfDateKey(dateKey));

/** The minutes of a local day a lesson or a break takes: `[{ date, start, end }]`, two when it passes midnight. */
function spansOf(startIso, minutes) {
  const date = localDateKey(startIso);
  const start = timeToMinutes(localTime(startIso));
  const end = start + (Number(minutes) || 0);
  if (end <= DAY_MINUTES) return [{ date, start, end }];
  return [{ date, start, end: DAY_MINUTES }, { date: addDays(date, 1), start: 0, end: end - DAY_MINUTES }];
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

function subtractRanges(ranges, taken) {
  let left = ranges.map(({ start, end }) => ({ start, end }));
  for (const busy of taken) {
    left = left.flatMap((range) => (busy.end <= range.start || busy.start >= range.end
      ? [range]
      : [{ start: range.start, end: busy.start }, { start: busy.end, end: range.end }].filter((part) => part.end > part.start)));
  }
  return left;
}

/**
 * The hours a person gave for a day: `{ ranges, match }`, or null when that day was not given. Days of
 * their own for single lessons (one_off_days) replace those of the regular place.
 */
export function oneOffPreference(entry, dayToken) {
  const [days, times] = Array.isArray(entry?.one_off_days)
    ? [entry.one_off_days, entry.one_off_times]
    : [entry?.preferred_days, entry?.preferred_times];
  const ranges = (normalizePreferredTimesToGrid(times) || [])
    .filter((row) => normalizeDayToken(row?.day) === dayToken)
    .flatMap((row) => (Array.isArray(row?.ranges) ? row.ranges : []))
    .map((range) => ({
      start: parseClockTimeToMinutes(range?.start),
      end: parseClockTimeToMinutes(range?.end, { allowEndOfDay: true }),
    }))
    .filter((range) => range.start != null && range.end != null && range.end > range.start);
  if (ranges.length > 0) return { ranges: mergeRanges(ranges), match: 'exact' };
  const wholeDay = (Array.isArray(days) ? days : []).some((day) => normalizeDayToken(day) === dayToken);
  return wholeDay ? { ranges: [{ start: 0, end: DAY_MINUTES }], match: 'flexible' } : null;
}

function compareCandidates(left, right) {
  return Number(left.last_contact?.outcome === 'not_now') - Number(right.last_contact?.outcome === 'not_now')
    || Number(right.match === 'exact') - Number(left.match === 'exact')
    || Number(right.priority) - Number(left.priority)
    || String(left.waiting_since).localeCompare(String(right.waiting_since));
}

/**
 * `lessons` hold their participants, `contacts` the calls already made, and `isSuspended(clientProfileId,
 * dateKey)` answers for the entries' clients. Returns the places that have someone to call, each with its
 * candidates; `count` is the number of different people who did not say no to this place.
 */
export function buildOneOffSlots({
  startDate, endDate, entries = [], instructors = [], capabilities = [], lessons = [], breaks = [], fullLeaveDays = [], contacts = [],
  isSuspended = () => false, now = new Date(),
}) {
  const today = todayKey(undefined, now);
  const nowMinutes = timeToMinutes(localTime(now));
  const dates = enumerateDateKeys(startDate > today ? startDate : today, endDate);
  const open = entries.filter((entry) => entry.accepts_one_off && entry.desired_service_id
    && ONE_OFF_ENTRY_STATUSES.includes(normalizeString(entry.status).toLowerCase()));
  if (dates.length === 0 || open.length === 0) return [];

  const busyByInstructorDay = new Map();
  const clientsByDay = new Map();
  const note = (map, key, value) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  };
  const liveLessons = lessons.filter((lesson) => lesson.status !== 'cancelled');
  for (const lesson of liveLessons) {
    for (const span of spansOf(lesson.datetime_start, lesson.duration_minutes)) {
      note(busyByInstructorDay, `${lesson.instructor_employee_id}|${span.date}`, span);
      for (const participant of lesson.participants || []) {
        if (PRESENT.has(participant.participant_status)) note(clientsByDay, `${participant.client_profile_id}|${span.date}`, lesson.id);
      }
    }
  }
  for (const pause of breaks) {
    for (const span of spansOf(pause.datetime_start, pause.duration_minutes)) note(busyByInstructorDay, `${pause.instructor_employee_id}|${span.date}`, span);
  }
  const onLeave = new Set(fullLeaveDays.map((row) => `${row.employee_id}|${row.leave_date}`));
  const active = new Set(instructors.filter((row) => row.is_active !== false).map((row) => row.id));
  const capabilitiesOf = new Map();
  for (const capability of capabilities) {
    if (active.has(capability.employee_id)) note(capabilitiesOf, capability.employee_id, capability);
  }
  const lastContact = new Map();
  for (const contact of [...contacts].sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)))) {
    lastContact.set(`${contact.waiting_list_entry_id}|${contact.instructor_employee_id}|${localDateKey(contact.offered_start)}`, contact);
  }

  const available = (entry, date) => !clientsByDay.has(`${entry.client_profile_id}|${date}`) && !isSuspended(entry.client_profile_id, date);
  const candidate = (entry, preference, instructorId, date, startTimes) => {
    const contact = lastContact.get(`${entry.id}|${instructorId}|${date}`);
    return {
      entry_id: entry.id,
      client_profile_id: entry.client_profile_id,
      match: preference.match,
      priority: Boolean(entry.priority_flag),
      waiting_since: entry.created_at || '',
      start_times: startTimes.map(formatWaitingListMatchTime),
      last_contact: contact ? { outcome: contact.outcome, at: contact.created_at, by: contact.created_by || null } : null,
    };
  };
  const finish = (slot, candidates) => ({
    ...slot,
    count: new Set(candidates.filter((row) => row.last_contact?.outcome !== 'not_now').map((row) => row.client_profile_id)).size,
    candidates: candidates.sort(compareCandidates),
  });

  const slots = [];
  for (const date of dates) {
    const day = token(date);
    const wanting = open
      .map((entry) => ({ entry, preference: oneOffPreference(entry, day) }))
      .filter(({ entry, preference }) => preference && available(entry, date));
    if (wanting.length === 0) continue;

    for (const [instructorId, taught] of capabilitiesOf) {
      if (onLeave.has(`${instructorId}|${date}`)) continue;
      const windowsByService = new Map(taught.map((capability) => [
        capability.service_id,
        getAvailabilityWindowsForDay(capability.availability_windows, day).map((window) => ({ start: timeToMinutes(window.start), end: timeToMinutes(window.end) })),
      ]));
      const taken = [...(busyByInstructorDay.get(`${instructorId}|${date}`) || [])];
      if (date === today) taken.push({ start: 0, end: nowMinutes });

      for (const free of subtractRanges(mergeRanges([...windowsByService.values()].flat()), taken)) {
        const candidates = wanting.flatMap(({ entry, preference }) => {
          const minutes = Number(entry.service?.duration_minutes) || 0;
          if (minutes <= 0) return [];
          const starts = new Set();
          for (const window of windowsByService.get(entry.desired_service_id) || []) {
            for (const range of preference.ranges) {
              const end = Math.min(free.end, window.end, range.end);
              for (let start = ceilMinutesToGrid(Math.max(free.start, window.start, range.start)); start + minutes <= end; start += GRID_STEP_MINUTES) starts.add(start);
            }
          }
          return starts.size > 0 ? [candidate(entry, preference, instructorId, date, [...starts].sort((left, right) => left - right))] : [];
        });
        if (candidates.length > 0) {
          slots.push(finish({
            id: `free|${instructorId}|${date}|${free.start}`, kind: 'free', date, instructor_id: instructorId, lesson_instance_id: null,
            start: formatWaitingListMatchTime(free.start), end: formatWaitingListMatchTime(free.end),
          }, candidates));
        }
      }
    }
  }

  const capabilityOf = new Map(capabilities.map((row) => [`${row.employee_id}|${row.service_id}`, row]));
  for (const lesson of liveLessons) {
    const [{ date, start }] = spansOf(lesson.datetime_start, lesson.duration_minutes);
    const end = start + Number(lesson.duration_minutes);
    if (lesson.status !== 'scheduled' || !dates.includes(date) || new Date(lesson.datetime_start) <= now) continue;
    if (!active.has(lesson.instructor_employee_id)) continue;
    const inLesson = new Set((lesson.participants || []).map((row) => row.client_profile_id));
    const present = (lesson.participants || []).filter((row) => PRESENT.has(row.participant_status)).length;
    const seats = (Number(capabilityOf.get(`${lesson.instructor_employee_id}|${lesson.service_id}`)?.max_students) || 0) - present;
    if (present === 0 || seats <= 0) continue;
    const candidates = open.flatMap((entry) => {
      if (entry.desired_service_id !== lesson.service_id || inLesson.has(entry.client_profile_id) || !available(entry, date)) return [];
      const preference = oneOffPreference(entry, token(date));
      return preference?.ranges.some((range) => start >= range.start && end <= range.end)
        ? [candidate(entry, preference, lesson.instructor_employee_id, date, [start])]
        : [];
    });
    if (candidates.length > 0) {
      slots.push(finish({
        id: `seat|${lesson.id}`, kind: 'seat', date, instructor_id: lesson.instructor_employee_id, lesson_instance_id: lesson.id, seats,
        start: formatWaitingListMatchTime(start), end: formatWaitingListMatchTime(end),
      }, candidates));
    }
  }
  return slots;
}
