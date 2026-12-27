/* eslint-env node */
/**
 * The answers of a public form as they are saved, whichever link the form was opened by
 * (api/student-required-forms, api/form-submissions, api/waiting-list-intake). The browser checks the
 * same things to help the person filling the form; what is kept is decided here.
 */
import { buildVisibleFormState, getQuestionsInOrder, isQuestionItem } from './forms-runtime.js';

/** Far above a long form with several drawn signatures. */
export const MAX_ANSWERS_BYTES = 1024 * 1024;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isPlain = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value);
// Postgres cannot store a NUL character.
const cleanText = (value) => (typeof value === 'string' ? value.replaceAll('\u0000', '') : value);

function readAnswer(question, value) {
  if (question.type === 'signature') {
    // A signature is what was drawn. Its encrypted form is made on the server only.
    if (!isObject(value) || !Array.isArray(value.strokes) || !value.strokes.length) return undefined;
    return { strokes: value.strokes, signed_at: typeof value.signed_at === 'string' ? cleanText(value.signed_at) : undefined };
  }
  if (Array.isArray(value)) return value.filter(isPlain).map(cleanText);
  return isPlain(value) ? cleanText(value) : undefined;
}

function isMissing(question, value) {
  if (question.question_type === 'approval') return value !== true;
  if (value === undefined || value === null || value === '') return true;
  return question.question_type === 'multi_select' && !(Array.isArray(value) && value.length > 0);
}

/**
 * Keeps the answers to the form's own questions, and refuses when a visible required one is missing.
 * `extraAnswers` are values that visibility rules read and that are not questions of the form.
 *
 * @returns {{ answers?: object, refusal?: { status: number, message: string } }}
 */
export function readPublicAnswers({ formSchema, visibilityRules, answers, extraAnswers = {} }) {
  const sent = isObject(answers) ? answers : {};
  if (Buffer.byteLength(JSON.stringify(sent), 'utf8') > MAX_ANSWERS_BYTES) {
    return { refusal: { status: 413, message: 'answers_too_large' } };
  }
  const kept = Object.fromEntries(getQuestionsInOrder(formSchema)
    .filter((question) => Object.hasOwn(sent, question.id))
    .map((question) => [question.id, readAnswer(question, sent[question.id])])
    .filter(([, value]) => value !== undefined));

  const visible = buildVisibleFormState({ formSchema, visibilityRules, answers: { ...kept, ...extraAnswers } });
  const missing = visible.sections.some((section) => section.items
    .some((item) => isQuestionItem(item) && item.required && isMissing(item, kept[item.id])));
  return missing ? { refusal: { status: 400, message: 'missing_required_answers' } } : { answers: kept };
}
