/* eslint-env node */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_ANSWERS_BYTES, readPublicAnswers } from './public-answers.js';

const question = (id, question_type, more = {}) => ({ id, type: 'local_question', question_type, label: id, ...more });
const formSchema = {
  kind: 'sectioned_form',
  sections: [{
    id: 's1',
    title: 'א',
    items: [
      question('name', 'short_text', { required: true }),
      question('agree', 'approval', { required: true }),
      question('days', 'multi_select', { required: true }),
      question('why', 'short_text', { required: true }),
      question('sign', 'signature'),
    ],
  }],
};
const visibilityRules = [{ id: 'v1', target_type: 'item', target_id: 'why', mode: 'all', rules: [{ source_question_id: 'name', operator: 'equals', value: 'אחר' }] }];
const full = { name: 'נועם', agree: true, days: ['1'] };
const read = (answers, more = {}) => readPublicAnswers({ formSchema, visibilityRules, answers, ...more });

test('a required question is needed only while it is shown', () => {
  assert.deepEqual(read(full).answers, full);
  for (const answers of [null, [], {}, { ...full, agree: 'true' }, { ...full, days: [] }, { ...full, name: '' }, { ...full, name: 'אחר' }]) {
    assert.deepEqual(read(answers).refusal, { status: 400, message: 'missing_required_answers' }, JSON.stringify(answers));
  }
  assert.ok(read({ ...full, name: 'אחר', why: 'סיבה' }).answers);
});

test('a rule may read a value that is not a question of the form', () => {
  const rules = [{ id: 'v2', target_type: 'item', target_id: 'why', mode: 'all', rules: [{ source_question_id: 'wl_phone', operator: 'is_not_empty' }] }];
  assert.ok(read(full, { visibilityRules: rules }).answers);
  assert.ok(read(full, { visibilityRules: rules, extraAnswers: { wl_phone: '1' } }).refusal);
});

test('only the form\'s own questions are kept, each in a shape it can have', () => {
  const { answers } = read({ ...full, other: 'x', rf_phone: '1', days: ['1', { a: 1 }, 'ב\u0000'], sign: { encrypted_payload: 'v1:gcm:a:b:c' } });
  assert.deepEqual(answers, { ...full, days: ['1', 'ב'] });
  const strokes = [[{ x: 1, y: 1 }]];
  assert.deepEqual(read({ ...full, sign: { strokes, encrypted_payload: 'x' } }).answers.sign, { strokes, signed_at: undefined });
});

test('answers above the size limit are refused', () => {
  assert.deepEqual(read({ ...full, name: 'x'.repeat(MAX_ANSWERS_BYTES) }).refusal, { status: 413, message: 'answers_too_large' });
});
