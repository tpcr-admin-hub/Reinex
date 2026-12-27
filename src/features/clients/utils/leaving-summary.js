const part = (count, one, many) => (count === 1 ? one : count > 1 ? `${count} ${many}` : '');

/** What a leaving did, for the message after it: only the things that happened. */
export function leavingSummary(change) {
  const done = [
    part(Number(change?.removed_participant_count || 0), 'מפגש אחד הוסר', 'מפגשים הוסרו'),
    part(Number(change?.freed_place_count || 0), 'מקום קבוע אחד התפנה', 'מקומות קבועים התפנו'),
    part(Number(change?.closed_waiting_count || 0), 'רשומת המתנה אחת נסגרה', 'רשומות המתנה נסגרו'),
  ].filter(Boolean);
  return done.length ? `העזיבה נרשמה: ${done.join(', ')}` : 'העזיבה נרשמה';
}
