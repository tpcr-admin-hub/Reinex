import { formatDateKey } from '../../../lib/date-key-format.js';
import { addDays } from '../../../lib/local-time.js';

/**
 * How a student's dated status reads on screen. The API sends `is_active` (today) and the next
 * scheduled change (`status_next`, `status_next_on`) from client_settings_history.
 *
 * - active: "פעיל"
 * - suspension_scheduled: active today, and suspended or leaving from a later date: "פעיל עד …" (the last day)
 * - suspended: inactive today with a return date: "מושהה, חוזר ב-…"
 * - inactive: inactive with no return date: "לא פעיל"
 */
export function describeStudentStatus(student) {
  const isActive = student?.is_active !== false;
  const next = student?.status_next || null;
  const nextOn = student?.status_next_on || null;

  if (isActive) {
    if (next === 'inactive' && nextOn) {
      return { state: 'suspension_scheduled', label: `פעיל עד ${formatDateKey(addDays(nextOn, -1))}`, changesOn: nextOn };
    }
    return { state: 'active', label: 'פעיל', changesOn: null };
  }
  if (next === 'active' && nextOn) {
    return { state: 'suspended', label: `מושהה, חוזר ב-${formatDateKey(nextOn)}`, changesOn: nextOn };
  }
  return { state: 'inactive', label: 'לא פעיל', changesOn: null };
}

/**
 * Checks the suspension dialog's dates. Returns a Hebrew message, or '' when the dates are valid.
 * The start is required; the return date is optional and must come after the start.
 */
export function validateSuspensionDates({ fromDate, returnDate }) {
  if (!fromDate) return 'יש לבחור תאריך התחלה';
  if (returnDate && returnDate <= fromDate) return 'תאריך החזרה חייב להיות אחרי תאריך ההשהיה';
  return '';
}

/**
 * A template's participants as the template screens show them: `shown` are the active and the
 * temporarily suspended students (each with `statusView`, so a suspended one can be muted with
 * its return date); `hidden` are the inactive students with no return date, shown on request.
 */
export function splitTemplateParticipants(participants) {
  const shown = [];
  const hidden = [];
  for (const participant of Array.isArray(participants) ? participants : []) {
    const statusView = describeStudentStatus(participant?.student);
    (statusView.state === 'inactive' ? hidden : shown).push({ ...participant, statusView });
  }
  return { shown, hidden };
}

/**
 * What a weekly lesson's card says about its students who are not active today: the status of its only
 * student ("מושהה, חוזר ב-…"), or how many of a group. Empty when everyone is active.
 */
export function describeInactiveParticipants(participants) {
  const statuses = (Array.isArray(participants) ? participants : []).map((participant) => describeStudentStatus(participant?.student));
  const away = statuses.filter(({ state }) => state === 'suspended' || state === 'inactive');
  if (away.length === 0) return '';
  if (statuses.length === 1) return away[0].label;
  return `לא פעילים כרגע: ${away.length} מתוך ${statuses.length}`;
}
