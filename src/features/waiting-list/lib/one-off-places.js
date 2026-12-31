import { formatDateKey } from '../../../lib/date-key-format.js';
import { dayLabel, dayTokenForJsDay } from '../../../lib/day-of-week.js';
import { addDays, weekdayOfDateKey } from '../../../lib/local-time.js';

/** The most days one call to one-off-offers takes: today and the 13 days after it. */
export function oneOffRange(today) {
  return { start_date: today, end_date: addDays(today, 13) };
}

/** Why an entry gets no offers of single lessons at all, or '' when it can get them. */
export function oneOffBlockedReason(entry) {
  if (!entry?.accepts_one_off) return 'ברשומה לא סומן "הצעות למפגש מזדמן". אפשר לסמן בעריכת הרשומה.';
  const [days, times] = Array.isArray(entry.one_off_days)
    ? [entry.one_off_days, entry.one_off_times]
    : [entry.preferred_days, entry.preferred_times];
  if (!days?.length && !times?.length) return 'לא נבחרו ימים למפגש מזדמן. אפשר לבחור אותם בעריכת הרשומה.';
  if (entry.service?.is_active === false) return 'השירות המבוקש הושבת, ולכן אין הצעות.';
  return '';
}

/** The places of one entry (GET one-off-offers with its `entry_id`), in the order of the calendar. */
export function listOneOffPlaces(payload) {
  return (payload?.slots || [])
    .map((slot) => {
      const [candidate] = slot.candidates;
      const first = candidate.start_times[0];
      const last = candidate.start_times.at(-1);
      return {
        key: slot.id,
        joins: slot.kind === 'seat',
        seats: slot.seats || 0,
        instructorName: slot.instructor_name,
        first,
        when: [
          dayLabel(dayTokenForJsDay(weekdayOfDateKey(slot.date))),
          formatDateKey(slot.date),
          first === last ? first : `התחלה בין ${first} ל-${last}`,
        ].join(' · '),
        date: slot.date,
        declined: candidate.last_contact?.outcome === 'not_now',
        to: `/calendar?date=${slot.date}&offers=${slot.instructor_id}`,
      };
    })
    .sort((left, right) => `${left.date} ${left.first}`.localeCompare(`${right.date} ${right.first}`));
}
