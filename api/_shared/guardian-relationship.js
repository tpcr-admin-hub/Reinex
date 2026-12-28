import { normalizeString } from './org-bff.js';

const WORDS = {
  father: ['אב', 'אבא', 'father', 'dad'],
  mother: ['אם', 'אמא', 'אימא', 'mother', 'mom'],
  self: ['עצמי', 'עצמית', 'self'],
  caretaker: ['מטפל', 'מטפלת', 'מטפל/ת', 'caretaker'],
  other: ['אחר', 'אחרת', 'אחר/ת', 'other'],
};
const CODE_OF_WORD = new Map(Object.entries(WORDS).flatMap(([code, words]) => words.map((word) => [word, code])));

/** The code client_guardians.relationship takes for a word a file or a person gives, or null when it is empty or unknown. */
export function readGuardianRelationship(raw) {
  return CODE_OF_WORD.get(normalizeString(raw).toLowerCase()) ?? null;
}
