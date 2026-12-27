import { formatInstant } from '../../../lib/local-time.js';

// already_participant needs no word: the student is in that lesson.
const NOT_JOINED_REASONS = {
  group_full: 'השיעור מלא',
  student_overlap: 'חפיפה עם שיעור אחר',
  client_suspended: 'השעיה בתאריך הזה',
  lesson_not_moved: 'השיעור נשאר במועד הקודם',
};

/**
 * The lessons a student who joined a template could not enter, with the reason; '' when there are none.
 * `futureLessons` is the `future_lessons` of the lesson-templates answer.
 */
export function describeNotJoinedLessons(futureLessons) {
  const lessons = (futureLessons?.not_joined || []).filter((lesson) => NOT_JOINED_REASONS[lesson.reason]);
  if (lessons.length === 0) return '';
  const dates = lessons.map((lesson) => (
    `${formatInstant(lesson.datetime_start, { day: 'numeric', month: 'numeric' })} (${NOT_JOINED_REASONS[lesson.reason]})`
  ));
  return `השיבוץ לשיעור הקבוע נשמר. לשיעורים האלה לא הייתה אפשרות להוסיף: ${dates.join(', ')}.`;
}
