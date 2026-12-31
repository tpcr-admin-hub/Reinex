import { dayLabel } from '../../../lib/day-of-week.js';
import { addDays } from '../../../lib/local-time.js';

const REASON_TEXT = {
  student_overlap: 'יש לתלמיד שיעור אחר באותו זמן.',
  student_busy: 'יש לתלמיד שיעור אחר באותו זמן.',
  instructor_busy: 'יש למדריך שיעור אחר באותו זמן.',
  not_generated: 'השיעור עדיין לא נוצר. אפשר לבחור אילו תאריכים להוסיף ליומן.',
};

function reasonText(item) {
  if (item.reason === 'group_full') {
    return item.max_students != null
      ? `הקבוצה מלאה (${item.participant_count} מתוך ${item.max_students}).`
      : 'הקבוצה מלאה.';
  }
  return REASON_TEXT[item.reason] || 'השיעור לא חזר ליומן.';
}

/**
 * The regular lessons a returning student did not get back, from the `status_change` of a student
 * save (api/students-list): lessons that exist and have no place, and dates with no lesson. One
 * group per regular lesson and reason, each with its dates and a link to the calendar. The regular places
 * that ended when the client left come first, with no dates. Empty when everything came back.
 */
export function describeReturnFollowUp(statusChange) {
  const items = [
    ...(Array.isArray(statusChange?.conflicts) ? statusChange.conflicts : []),
    ...(Array.isArray(statusChange?.missing_template_dates) ? statusChange.missing_template_dates : []),
  ].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));

  const groups = new Map();
  for (const item of items) {
    const text = reasonText(item);
    const key = [item.template_id, item.time, text].join('|');
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        title: [item.service_name || 'שיעור', item.time, item.instructor_name].filter(Boolean).join(' · '),
        reason: text,
        dates: [],
      });
    }
    groups.get(key).dates.push({
      date: item.date,
      to: `/calendar?date=${item.date}${item.lesson_instance_id ? `&lesson=${item.lesson_instance_id}` : ''}`,
      ...(item.reason === 'not_generated' ? { create: { template_id: item.template_id, target_date: item.date } } : {}),
    });
  }
  const lost = (Array.isArray(statusChange?.lost_places) ? statusChange.lost_places : []).map((place) => ({
    key: `place|${place.template_id}`,
    title: [place.service_name || 'שיעור', dayLabel(place.day_of_week), place.time].filter(Boolean).join(' · '),
    reason: place.reason === 'taken'
      ? 'המקום הקבוע ניתן בינתיים לתלמיד אחר. צריך לשבץ מחדש.'
      : 'המקום הקבוע התפנה בעזיבה. כדי לחזור אליו צריך לשבץ מחדש.',
    dates: [],
  }));
  return [...lost, ...groups.values()];
}

export const createKey = (item) => `${item.template_id}|${item.target_date}`;

// The longest range calendar/generate takes in one call (MAX_GENERATION_DAYS), as the last day after the first.
const RANGE_DAYS = 30;

/** The chosen lessons in lists that each fit one call to calendar/generate. */
export function batchLessonsToCreate(items) {
  const batches = [];
  for (const item of [...items].sort((a, b) => a.target_date.localeCompare(b.target_date))) {
    const last = batches.at(-1);
    if (last && item.target_date <= addDays(last[0].target_date, RANGE_DAYS)) last.push(item);
    else batches.push([item]);
  }
  return batches;
}

/**
 * What calendar/generate did with the chosen lessons: the keys now in the calendar (`done`: created, or
 * there already), and the reason of each one that is not (`failed`, by key).
 */
export function readCreatedLessons(items, payload) {
  const inCalendar = [...(payload?.applied?.createdInstances || []), ...(payload?.skipped_existing || [])];
  const done = new Set(inCalendar.map(createKey));
  const reasons = new Map((payload?.actionable_issues || [])
    .filter((issue) => issue.retry_item)
    .map((issue) => [createKey(issue.retry_item), issue.message]));
  const left = items.map(createKey).filter((key) => !done.has(key));
  return {
    done: items.map(createKey).filter((key) => done.has(key)),
    failed: new Map(left.map((key) => [key, reasons.get(key) || 'השיעור לא נוצר. כדאי לבדוק את השיעור הקבוע.'])),
  };
}
