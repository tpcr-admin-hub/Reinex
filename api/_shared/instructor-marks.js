/* eslint-env node */
import { readParticipantWorkflowMetadata } from './calendar-workflow-decisions.js';

const INSTRUCTOR_MARKS = new Set(['scheduled', 'attended', 'no_show']);

/**
 * Why an instructor may not save this mark, or null. They say who came and who did not, and undo their
 * own mark. Cancelling a participant, waiving a charge and deciding pay are the office's, and so is any
 * change of a mark that already carries one of those decisions, or that the office made or approved.
 * The rule: docs/product/roles-and-permissions.md.
 *
 * @param {{ requestedStatus: string, participant: any, sendsDecision: boolean, markedByOffice?: boolean }} mark
 *   `sendsDecision`: the request carries a waiver or a pay decision; `markedByOffice`: see `isMarkedByOffice`
 */
export function instructorMarkRefusal({ requestedStatus, participant, sendsDecision, markedByOffice = false }) {
  if (!INSTRUCTOR_MARKS.has(requestedStatus) || !INSTRUCTOR_MARKS.has(participant.participant_status || 'scheduled')) {
    return { message: 'ביטול הגעה, וכל שינוי שלו, נעשים במשרד.', code: 'cancellation_is_for_the_office' };
  }
  const { decision } = readParticipantWorkflowMetadata(participant.metadata).instructor_compensation;
  if (sendsDecision || participant.charge_waived_at || ['compensated', 'not_compensated'].includes(decision)) {
    return { message: 'במפגש הזה כבר יש החלטה של המשרד על חיוב או שכר, ולכן הסימון משתנה רק במשרד.', code: 'finance_decision_is_for_the_office' };
  }
  if (markedByOffice) {
    return { message: 'המשרד כבר טיפל בסימון הזה, ולכן הוא משתנה רק במשרד.', code: 'mark_handled_by_the_office' };
  }
  return null;
}

/**
 * Whether the mark in force was made or approved by the office. Going back to "scheduled" clears who
 * marked, so the instructor can mark again.
 *
 * @param {{ participant_status?: string, attendance_confirmed_by?: string|null }} participant
 * @param {Set<string>} officeUserIds from `loadOfficeUserIds`
 */
export function isMarkedByOffice(participant, officeUserIds) {
  return (participant.participant_status || 'scheduled') !== 'scheduled'
    && Boolean(participant.attendance_confirmed_by) && officeUserIds.has(participant.attendance_confirmed_by);
}

/** The accounts of the organization that work on all of it: owner, admin and office. */
export async function loadOfficeUserIds(client, orgId) {
  const { data, error } = await client.from('org_memberships')
    .select('user_id').eq('org_id', orgId).in('role', ['owner', 'admin', 'office']);
  if (error) throw error;
  return new Set(data.map((member) => member.user_id));
}
