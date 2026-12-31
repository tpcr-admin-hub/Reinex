export function getParticipantPerson(participant) {
  if (!participant || typeof participant !== 'object') {
    return null;
  }

  return participant.student || participant.client_profile || null;
}

export function getParticipantDisplayName(participant, fallback = 'ללא לקוח/ה') {
  const person = getParticipantPerson(participant);
  if (!person) {
    return fallback;
  }

  const fullName = typeof person.full_name === 'string' ? person.full_name.trim() : '';
  if (fullName) {
    return fullName;
  }

  const composedName = [person.first_name, person.middle_name, person.last_name]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean)
    .join(' ');

  return composedName || fallback;
}

const CANCELLED_STATUSES = new Set(['cancelled_student', 'cancelled_clinic']);

/** The participants still in the lesson. When everyone cancelled, all of them, so the lesson keeps its names. */
export function participantsStillIn(participants) {
  const all = Array.isArray(participants) ? participants : [];
  const remaining = all.filter((participant) => !CANCELLED_STATUSES.has(participant?.participant_status));
  return remaining.length > 0 ? remaining : all;
}

export function getParticipantDisplayNames(participants, fallback = 'ללא לקוח/ה') {
  const names = Array.isArray(participants)
    ? participants
      .map((participant) => getParticipantDisplayName(participant, ''))
      .filter(Boolean)
    : [];

  return names.length ? names : [fallback];
}

export function resolveParticipantReminderContact(participant) {
  const person = getParticipantPerson(participant);
  const guardian = participant?.student?.primary_guardian || participant?.client_profile?.primary_guardian || null;

  if (guardian) {
    return {
      source: 'guardian',
      name: [guardian.first_name, guardian.middle_name, guardian.last_name].filter(Boolean).join(' ') || 'הורה/אפוטרופוס',
      phone: guardian.phone || null,
      email: guardian.email || null,
    };
  }

  return {
    source: person === participant?.student ? 'student' : 'client_profile',
    name: getParticipantDisplayName(participant, 'לקוח/ה'),
    phone: person?.phone || null,
    email: person?.email || null,
  };
}

/** What the office is told before a participant is taken out of a lesson. */
export function removalDescription({ fromTemplate = false, reminderSent = false } = {}) {
  return [
    'לא יירשמו היעדרות, חיוב או שכר, כאילו לא היה שיבוץ לשיעור הזה.',
    fromTemplate ? 'ההסרה היא מהשיעור הזה בלבד. השיעור הקבוע לא משתנה.' : '',
    reminderSent ? 'כבר נשלחה תזכורת לשיעור, כדאי לעדכן.' : '',
  ].filter(Boolean).join(' ');
}

/**
 * The reminder badge of a calendar card. It counts everyone the reminder is about: whoever is not marked
 * yet, and whoever got a message, also after being marked (so a sent message never leaves the count).
 * The bell counts messages sent; ✅ counts arrivals confirmed, once everyone got a message and someone
 * confirmed. `shown` is false when nobody is left to remind. `participants` are participantsStillIn.
 */
export function summarizeReminders(participants = []) {
  const isUnmarked = (participant) => (participant?.participant_status || 'scheduled') === 'scheduled';
  const counted = participants.filter((participant) => isUnmarked(participant) || participant?.reminder_sent);
  const total = counted.length;
  const sent = counted.filter((participant) => participant.reminder_sent).length;
  const accepted = counted.filter((participant) => participant.reminder_seen).length;
  return {
    shown: counted.some(isUnmarked),
    total,
    sent,
    accepted,
    badge: sent === total && accepted > 0 ? `✅ ${accepted}/${total}` : `🔔 ${sent}/${total}`,
  };
}
