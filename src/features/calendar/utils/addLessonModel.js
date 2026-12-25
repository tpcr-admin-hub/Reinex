// Pure helpers of the "שיעור חדש" form (AddLessonDialog). Keep this module free of React and
// '@/...' path aliases so node:test can import it directly.
import { resolveMutationError } from './lessonDialogModel.js';

export const CONFLICT_CHECK_FAILED = 'לא ניתן לבדוק התנגשויות.';

export function buildParticipantToken(kind, id) {
  return `${kind}:${id}`;
}

export function parseParticipantToken(token) {
  const [kind, id] = String(token || '').split(':');
  if (!id) return null;
  if (kind !== 'student' && kind !== 'client') return null;
  return { kind, id };
}

/** The form's participants in display order; the first one is the main client. */
export function listParticipantTokens(form) {
  return [
    ...(form?.student_ids || []).map((id) => buildParticipantToken('student', id)),
    ...(form?.client_profile_ids || []).map((id) => buildParticipantToken('client', id)),
  ];
}

export function removeParticipant(form, token) {
  const parsed = parseParticipantToken(token);
  if (!parsed) return form;
  const field = parsed.kind === 'student' ? 'student_ids' : 'client_profile_ids';
  return { ...form, [field]: form[field].filter((id) => String(id) !== parsed.id) };
}

/** The form with another main client; `nextToken` '' clears it. The added participants stay. */
export function replaceMainParticipant(form, nextToken) {
  const rest = removeParticipant(removeParticipant(form, listParticipantTokens(form)[0]), nextToken);
  const next = parseParticipantToken(nextToken);
  if (!next) return rest;
  const field = next.kind === 'student' ? 'student_ids' : 'client_profile_ids';
  return { ...rest, [field]: [next.id, ...rest[field]] };
}

/**
 * The key of a create request: the same content keeps its key, so sending it again after a lost
 * answer returns the lesson the first request saved; other content gets a new key.
 */
export function createRequestKeeper(newKey) {
  let signature = null;
  let key = null;
  return (content) => {
    const next = JSON.stringify(content);
    if (next !== signature) {
      signature = next;
      key = newKey();
    }
    return key;
  };
}

/** The lessons behind the shown overlaps: sent with the save, which goes past these and no others. */
export function acknowledgedLessonIds(conflicts) {
  return Array.from(new Set((conflicts || []).map((conflict) => conflict?.instance_id).filter(Boolean)));
}

/** The overlaps a save was refused for, or null when the error is another one. */
export function readLessonOverlapRefusal(error) {
  const data = error?.data;
  return error?.status === 409 && data?.code === 'lesson_overlap' && Array.isArray(data.conflicts) && data.conflicts.length > 0
    ? data.conflicts
    : null;
}

/** The server found no price for the lesson on its date: the form asks for one. */
export function isMissingLessonPrice(error) {
  return error?.data?.code === 'missing_direct_client_charge_amount';
}

/** Whether closing the form would lose something the user chose. */
export function hasLessonDraft({ form, initial, price = '', override = false }) {
  return listParticipantTokens(form).length > 0
    || String(price).trim() !== ''
    || override
    || (Boolean(form?.service_id) && form.service_id !== initial?.service_id);
}

const CREATE_ERROR_MESSAGES = {
  invalid_direct_client_charge_amount: 'המחיר שהוקלד לשיעור אינו תקין.',
  forbidden_can_only_create_lessons_for_yourself: 'אפשר ליצור שיעורים רק בלוח שלך.',
  invalid_instructor_employee_id: 'אי אפשר לשבץ את מי שנבחר/ה להדרכה. יש לרענן את הדף ולבחור מחדש.',
  outside_instructor_service_availability:
    'השעה שנבחרה מחוץ לחלונות הזמינות. לשיבוץ בשעה הזו יש להפעיל "שיבוץ חד-פעמי חריג" ולציין סיבה.',
};

export function resolveCreateLessonError(error) {
  return CREATE_ERROR_MESSAGES[error?.data?.message] || resolveMutationError(error, 'יצירת השיעור נכשלה.');
}
