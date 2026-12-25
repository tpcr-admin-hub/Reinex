import { buildInitialAnswers } from '../../forms/lib/form-schema.js';

/**
 * What the report drawer loaded, only when it belongs to the participant the drawer is open for.
 * `loaded` is `{ participantId, payload }` or `{ participantId, error }`; null means still loading.
 */
export function loadedReportFor(loaded, participantId) {
  return loaded && participantId && loaded.participantId === participantId ? loaded : null;
}

/** Was anything filled in the report since the form opened? */
export function hasFilledAnswers(formSchema, answers) {
  if (!formSchema) return false;
  return JSON.stringify(answers ?? {}) !== JSON.stringify(buildInitialAnswers(formSchema));
}
