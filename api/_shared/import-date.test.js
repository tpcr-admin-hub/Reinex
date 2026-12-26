import test from 'node:test';
import assert from 'node:assert/strict';
import { readImportedBirthDate } from './import-date.js';

const TODAY = '2026-12-26';
const read = (raw) => readImportedBirthDate(raw, TODAY);

test('a birth date is read in the ways people write it in Israel', () => {
  for (const text of ['6.5.2015', '06.05.2015', '6/5/2015', '6-5-2015', '6.5.15', ' 06/05/15 ', '2015-05-06', '2015-5-6']) {
    assert.deepEqual(read(text), { value: '2015-05-06', valid: true }, text);
  }
  assert.equal(read('1.2.62').value, '1962-02-01', 'two digits never mean a year that has not come');
});

test('an empty cell is no date; a date that does not exist or has not come is refused', () => {
  for (const empty of [null, undefined, '', '  ']) assert.deepEqual(read(empty), { value: null, valid: true });
  for (const text of ['31.2.2015', '6.13.2015', '27.12.2026', '1.1.1800', '6.5/2015', 'מאי 2015', '2015']) {
    assert.deepEqual(read(text), { value: null, valid: false }, text);
  }
});
