import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SAFETY_NOTE_MAX_LENGTH, safetyNoteSuggestions, withSuggestion } from './safety-note.js';

const submission = (id, formId, submittedAt, hits, status = 'submitted') => ({
  id, form_id: formId, form_name: `טופס ${formId}`, submitted_at: submittedAt, metadata: { workflow_status: status }, alert_flags: { hits },
});
const hit = (label, value) => ({ question_label: label, answer_value: value });

test('only the last submitted copy of each form is offered', () => {
  const suggestions = safetyNoteSuggestions([
    submission('old', 'a', '2026-01-01T10:00:00Z', [hit('אפילפסיה', true)]),
    submission('new', 'a', '2026-05-01T10:00:00Z', [hit('אלרגיות', true), hit('סוג', ['דבורים', 'אבק'])]),
    submission('sent', 'a', '2026-06-01T10:00:00Z', [hit('לא נשלח', true)], 'pending'),
    submission('other', 'b', '2026-02-01T10:00:00Z', [hit('תרופות', 'אינסולין')]),
  ]);
  assert.deepEqual(suggestions.map(({ formName, text }) => [formName, text]), [
    ['טופס a', 'אלרגיות: כן'], ['טופס a', 'סוג: דבורים, אבק'], ['טופס b', 'תרופות: אינסולין'],
  ]);
  assert.deepEqual(safetyNoteSuggestions(null), []);
});

test('an answer is added to what is written, and never cut', () => {
  assert.equal(withSuggestion('', 'אלרגיות: כן'), 'אלרגיות: כן');
  assert.equal(withSuggestion(' מזרק בתיק ', 'אלרגיות: כן'), 'מזרק בתיק, אלרגיות: כן');
  assert.equal(withSuggestion('א'.repeat(SAFETY_NOTE_MAX_LENGTH), 'עוד'), null);
});
