const REASON_TEXT = {
  student_overlap: 'יש לתלמיד שיעור אחר באותו זמן.',
  student_busy: 'יש לתלמיד שיעור אחר באותו זמן.',
  instructor_busy: 'יש למדריך שיעור אחר באותו זמן.',
  not_generated: 'השיעור עדיין לא נוצר. יצירת השיעורים של אותו שבוע תוסיף אותו ליומן.',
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
 * group per regular lesson and reason, each with its dates and a link to the calendar. Empty when
 * everything came back.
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
    });
  }
  return [...groups.values()];
}
