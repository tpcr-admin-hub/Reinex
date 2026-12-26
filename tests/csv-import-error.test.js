import test from 'node:test';
import assert from 'node:assert/strict';
import { csvImportErrorMessage } from '../src/features/admin/lib/csv-import-error.js';

const FALLBACK = 'בדיקת הקובץ נכשלה.';

test('a file problem keeps the Hebrew message and hint of the server', () => {
  const error = { status: 400, data: { code: 'unrecognized_columns', message: 'עמודות לא מוכרות: X', hint: 'עמודות חוקיות: שם פרטי' } };
  assert.equal(csvImportErrorMessage(error, FALLBACK), 'עמודות לא מוכרות: X. עמודות חוקיות: שם פרטי');
  assert.equal(csvImportErrorMessage({ data: { message: 'too_many_rows', limit: 500 } }, FALLBACK), 'אפשר לייבא עד 500 שורות בקובץ אחד.');
  assert.match(csvImportErrorMessage({ data: { message: 'malformed_csv' } }, FALLBACK), /מרכאות שלא נסגרו/);
});

test('a raw code or English text is never shown', () => {
  assert.equal(csvImportErrorMessage({ message: 'failed_to_load_tags', data: { message: 'failed_to_load_tags' } }, FALLBACK), FALLBACK);
  assert.equal(csvImportErrorMessage(new Error('Failed to parse'), FALLBACK), FALLBACK);
  assert.equal(csvImportErrorMessage(null, FALLBACK), FALLBACK);
});
