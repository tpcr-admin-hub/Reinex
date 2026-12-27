import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clearAnswersDraft, readAnswersDraft, saveAnswersDraft } from './answers-draft.js';
import { normalizeFormSchema } from './form-schema.js';

function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

const question = (id, type) => ({ id, type: 'local_question', question_type: type, label: id });
const schema = (...questions) => normalizeFormSchema({ version: 3, kind: 'sectioned_form', sections: [{ id: 's', title: 'פרטים', items: questions }] });
const form = schema(question('allergy', 'short_text'), question('sign', 'signature'));
const HOUR = 60 * 60 * 1000;

test('answers come back in the same tab, without the signature', () => {
  const storage = memoryStorage();
  saveAnswersDraft('one', { schema: form, answers: { allergy: 'דבורים', sign: { strokes: [[1, 2]] } }, intake: { notes: 'בוקר' } }, { storage });
  assert.deepEqual(readAnswersDraft('one', form, { storage }), { answers: { allergy: 'דבורים' }, intake: { notes: 'בוקר' } });
  assert.equal(readAnswersDraft('two', form, { storage }), null);
});

test('a question the form no longer has is left out', () => {
  const storage = memoryStorage();
  saveAnswersDraft('one', { schema: form, answers: { allergy: 'דבורים' } }, { storage });
  assert.deepEqual(readAnswersDraft('one', schema(question('other', 'short_text')), { storage }).answers, {});
});

test('nothing is left after sending, or after some hours', () => {
  const storage = memoryStorage();
  saveAnswersDraft('sent', { schema: form, answers: { allergy: 'א' } }, { storage, now: 0 });
  clearAnswersDraft('sent', { storage });
  assert.equal(storage.length, 0);
  saveAnswersDraft('old', { schema: form, answers: { allergy: 'א' } }, { storage, now: 0 });
  assert.equal(readAnswersDraft('another', form, { storage, now: 13 * HOUR }), null);
  assert.equal(storage.length, 0);
});

test('a browser that refuses storage does not stop the form', () => {
  const refusing = { get length() { throw new Error('denied'); }, getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('denied'); } };
  saveAnswersDraft('one', { schema: form, answers: {} }, { storage: refusing });
  assert.equal(readAnswersDraft('one', form, { storage: refusing }), null);
  clearAnswersDraft('one', { storage: refusing });
});
