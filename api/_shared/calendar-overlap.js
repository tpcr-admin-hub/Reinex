/* eslint-env node */
/**
 * What else stands in an instructor's time: the breaks under a lesson, and the lessons under a break.
 * Neither is refused; the office sees it and decides (60-calendar-and-sessions.md).
 */
import { withOrgScope } from './org-bff.js';
import { localTime } from './local-time.js';

const MINUTE_MS = 60000;
// The longest a break or a lesson can be, so one that started earlier is still read.
const LONGEST_MS = 24 * 60 * MINUTE_MS;

const BREAK_NAMES = { break: 'הפסקה', meeting: 'פגישה', unavailable: 'חסימה', personal: 'זמן אישי' };

/** The rows of `table` of one instructor that overlap the minutes; throws when the database cannot answer. */
async function overlapping(client, orgId, table, columns, { instructorId, start, minutes }) {
  const startMs = new Date(start).getTime();
  const endMs = startMs + Number(minutes) * MINUTE_MS;
  const { data, error } = await withOrgScope(client, table, orgId)
    .select(columns)
    .eq('instructor_employee_id', instructorId)
    .gt('datetime_start', new Date(startMs - LONGEST_MS).toISOString())
    .lt('datetime_start', new Date(endMs).toISOString())
    .order('datetime_start', { ascending: true });
  if (error) throw error;
  return data.filter((row) => new Date(row.datetime_start).getTime() + Number(row.duration_minutes) * MINUTE_MS > startMs);
}

const hours = (row) => {
  const start = new Date(row.datetime_start);
  return `${localTime(start)}–${localTime(new Date(start.getTime() + Number(row.duration_minutes) * MINUTE_MS))}`;
};

/** The breaks under a lesson, as conflicts of `calendar/conflicts/check`. */
export async function findBreakConflicts(client, orgId, lesson) {
  const rows = await overlapping(client, orgId, 'instructor_breaks', 'id, datetime_start, duration_minutes, break_type, note', lesson);
  return rows.map((row) => ({
    type: 'break_overlap',
    break_id: row.id,
    message: `בשעות ${hours(row)} רשומה למדריך/ה ${BREAK_NAMES[row.break_type] || BREAK_NAMES.break}${row.note ? ` (${row.note})` : ''}.`,
    datetime_start: row.datetime_start,
    duration_minutes: row.duration_minutes,
  }));
}

/** The hours of the lessons under a saved break, without the cancelled ones. */
export async function findLessonsUnderBreak(client, orgId, row) {
  const lessons = await overlapping(client, orgId, 'lesson_instances', 'id, datetime_start, duration_minutes, status', {
    instructorId: row.instructor_employee_id, start: row.datetime_start, minutes: row.duration_minutes,
  });
  return lessons.filter((lesson) => !String(lesson.status || '').startsWith('cancelled')).map(hours);
}
