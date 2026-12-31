import { localDateTimeToUtc } from '../../../lib/local-time.js';

const OUTCOME_LABELS = Object.freeze({ no_answer: 'לא ענה', not_now: 'לא מתאים הפעם', accepted: 'אישר' });

export const offerKey = (instructorId, date) => `${instructorId}|${date}`;

/** For each instructor and day: its places, and how many different people can still be offered one. */
export function groupOffers(offers) {
  const groups = new Map();
  for (const slot of offers?.slots || []) {
    const key = offerKey(slot.instructor_id, slot.date);
    if (!groups.has(key)) groups.set(key, { slots: [], people: new Set() });
    const group = groups.get(key);
    group.slots.push(slot);
    for (const candidate of slot.candidates) {
      if (candidate.last_contact?.outcome !== 'not_now') group.people.add(candidate.client_profile_id);
    }
  }
  return new Map([...groups].map(([key, { slots, people }]) => [key, {
    slots: [...slots].sort((left, right) => left.start.localeCompare(right.start)),
    count: people.size,
  }]));
}

/** The text of the badge's tooltip. */
export function offerCountLabel(count) {
  return count === 1 ? 'מתאים אחד להצעת מפגש' : `${count} מתאימים להצעת מפגש`;
}

export function outcomeLabel(contact) {
  return OUTCOME_LABELS[contact?.outcome] || '';
}

/** What the new lesson window opens with: the time as the calendar's own selection, and the client. */
export function offerBooking({ slot, person, time }) {
  const start = new Date(`${slot.date}T${time}:00`); // A grid Date (gridTime.js).
  return {
    selection: {
      start,
      end: new Date(start.getTime() + person.duration_minutes * 60000),
      resourceId: slot.instructor_id,
    },
    serviceId: person.service_id,
    participant: person.student_id ? { student_id: person.student_id } : { client_profile_id: person.client_profile_id },
  };
}

/**
 * The change of the waiting list entry of a person who wants no more offers: one who also waits for a
 * regular place (or has one) keeps waiting, and the entry of anyone else closes.
 */
export function stopOffersChange(entry) {
  return entry.seeks_regular_slot === false ? { status: 'closed' } : { accepts_one_off: false };
}

/** The body that records what a person answered about one place. */
export function contactBody({ slot, candidate, time, outcome }) {
  return {
    waiting_list_entry_id: candidate.entry_id,
    instructor_employee_id: slot.instructor_id,
    offered_start: localDateTimeToUtc(slot.date, time),
    outcome,
  };
}

/** Whether a saved lesson (the body it was created with) is of the person an offer was for. */
export function isLessonOfPerson(lesson, person) {
  return (lesson?.student_ids || []).includes(person.student_id)
    || (lesson?.client_profile_ids || []).includes(person.client_profile_id);
}
