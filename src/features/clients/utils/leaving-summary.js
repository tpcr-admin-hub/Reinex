const part = (count, one, many) => (count === 1 ? one : count > 1 ? `${count} ${many}` : '');

/** The lessons of today that had already started: they stay, and wait for a mark. Empty when there are none. */
export function startedLessonsNote(change) {
  const count = change?.kept_started_participant_ids?.length || 0;
  if (!count) return '';
  return count === 1
    ? '. מפגש של היום שכבר התחיל נשאר ביומן, וצריך לסמן בו נוכחות.'
    : `. ${count} מפגשים של היום שכבר התחילו נשארו ביומן, וצריך לסמן בהם נוכחות.`;
}

/** What a leaving did, for the message after it: only the things that happened. */
export function leavingSummary(change) {
  const done = [
    part(Number(change?.removed_participant_count || 0), 'מפגש אחד הוסר', 'מפגשים הוסרו'),
    part(Number(change?.freed_place_count || 0), 'מקום קבוע אחד התפנה', 'מקומות קבועים התפנו'),
    part(Number(change?.closed_waiting_count || 0), 'רשומת המתנה אחת נסגרה', 'רשומות המתנה נסגרו'),
  ].filter(Boolean);
  return `${done.length ? `העזיבה נרשמה: ${done.join(', ')}` : 'העזיבה נרשמה'}${startedLessonsNote(change)}`;
}
