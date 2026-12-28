/* eslint-env node */
import { readParticipantWorkflowMetadata } from './calendar-workflow-decisions.js';

const INSTRUCTOR_MARKS = new Set(['scheduled', 'attended', 'no_show']);

/**
 * Why an instructor may not save this mark, or null. They say who came and who did not, and undo their
 * own mark. Cancelling a participant, waiving a charge and deciding pay are the office's, and so is any
 * change of a mark that already carries one of those decisions.
 * The rule: docs/product/roles-and-permissions.md.
 *
 * @param {{ requestedStatus: string, participant: any, sendsDecision: boolean }} mark `sendsDecision`: the request
 *   carries a waiver or a pay decision
 */
export function instructorMarkRefusal({ requestedStatus, participant, sendsDecision }) {
  if (!INSTRUCTOR_MARKS.has(requestedStatus) || !INSTRUCTOR_MARKS.has(participant.participant_status || 'scheduled')) {
    return { message: 'ביטול הגעה, וכל שינוי שלו, נעשים במשרד.', code: 'cancellation_is_for_the_office' };
  }
  const { decision } = readParticipantWorkflowMetadata(participant.metadata).instructor_compensation;
  if (sendsDecision || participant.charge_waived_at || ['compensated', 'not_compensated'].includes(decision)) {
    return { message: 'במפגש הזה כבר יש החלטה של המשרד על חיוב או שכר, ולכן הסימון משתנה רק במשרד.', code: 'finance_decision_is_for_the_office' };
  }
  return null;
}
