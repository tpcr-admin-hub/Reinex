import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildInitialAnswers } from '../src/features/forms/lib/form-schema.js';
import { hasFilledAnswers, loadedReportFor } from '../src/features/sessions/lib/report-draft.js';

const schema = {
  sections: [{
    id: 'section-1',
    title: 'מהלך השיעור',
    questions: [
      { id: 'summary', type: 'long_text', label: 'סיכום' },
      { id: 'skills', type: 'multi_select', label: 'מיומנויות', options: [{ value: 'balance', label: 'שיווי משקל' }] },
    ],
  }],
};

describe('the report drawer shows only the participant it is open for', () => {
  const loaded = { participantId: 'participant-1', payload: { form: {} } };

  it('gives nothing while another participant is still loading', () => {
    assert.equal(loadedReportFor(loaded, 'participant-2'), null);
    assert.equal(loadedReportFor(null, 'participant-1'), null);
    assert.equal(loadedReportFor({ payload: {} }, undefined), null);
    assert.equal(loadedReportFor(loaded, 'participant-1'), loaded);
  });
});

describe('the report drawer asks before it closes only when something was filled', () => {
  it('a form as it opened is not filled', () => {
    assert.equal(hasFilledAnswers(schema, buildInitialAnswers(schema)), false);
    assert.equal(hasFilledAnswers(null, { summary: 'טקסט' }), false);
  });

  it('typing or choosing an answer fills it, and clearing it empties it again', () => {
    const initial = buildInitialAnswers(schema);
    assert.equal(hasFilledAnswers(schema, { ...initial, summary: 'רכיבה טובה' }), true);
    assert.equal(hasFilledAnswers(schema, { ...initial, skills: ['balance'] }), true);
    assert.equal(hasFilledAnswers(schema, { ...initial, summary: initial.summary }), false);
  });
});
