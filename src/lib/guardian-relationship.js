/** What a guardian is to a client, as client_guardians.relationship holds it, with the words the product shows. */
export const GUARDIAN_RELATIONSHIP_OPTIONS = [
  { value: 'father', label: 'אב' },
  { value: 'mother', label: 'אם' },
  { value: 'self', label: 'עצמי' },
  { value: 'caretaker', label: 'מטפל/ת' },
  { value: 'other', label: 'אחר' },
];

/** The word for a relationship code; '' when there is none. */
export function guardianRelationshipLabel(relationship) {
  return GUARDIAN_RELATIONSHIP_OPTIONS.find((option) => option.value === relationship)?.label ?? '';
}
