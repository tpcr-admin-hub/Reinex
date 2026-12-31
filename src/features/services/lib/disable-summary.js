import { formatDateKey } from '../../../lib/date-key-format.js';

const count = (number, one, many) => (number === 1 ? one : `${number} ${many}`);

/** What disabling a service does, in lines; `usage` is the answer of GET /api/services/:id?view=usage. */
export function describeServiceDisabling(usage, lastLessonKey = '') {
  const { weekly_lessons: weekly, weekly_students: students, scheduled_lessons: scheduled, waiting } = usage;
  const lines = [];
  if (weekly > 0) {
    lines.push(`${count(weekly, 'שיעור קבוע אחד', 'שיעורים קבועים')} (${count(students, 'תלמיד/ה אחד/ת', 'תלמידים')}) לא ייצרו שיעורים חדשים. הם נשארים במערכת, ומסומנים "השירות הושבת".`);
  }
  if (scheduled > 0) {
    const last = lastLessonKey ? `, עד ${formatDateKey(lastLessonKey)}` : '';
    lines.push(scheduled === 1
      ? `שיעור אחד שכבר ביומן יתקיים כרגיל${lastLessonKey ? `, ב-${formatDateKey(lastLessonKey)}` : ''}.`
      : `${scheduled} שיעורים שכבר ביומן יתקיימו כרגיל${last}.`);
  }
  if (waiting > 0) lines.push(`${count(waiting, 'פנייה אחת', 'פניות')} ברשימת ההמתנה לשירות הזה לא יקבלו הצעות שיבוץ.`);
  if (lines.length === 0) lines.push('אין שיעורים או ממתינים לשירות הזה.');
  return lines;
}
