import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggestFieldMap } from './suggestFieldMap.js';

const columns = (map) => Object.fromEntries(Object.entries(map).map(([field, source]) => [field, source.column]));
const file = (sourceReference, headers) => ({ sourceReference, headers });

test('the usual column names are chosen, whatever their quotes and spaces', () => {
  const map = suggestFieldMap('customer', [file('a', ['שם פרטי', ' שם  משפחה', 'ת"ז', 'דוא״ל', 'צבע סוס'])]);
  assert.deepEqual(columns(map), { first_name: 'שם פרטי', last_name: ' שם  משפחה', identity_number: 'ת"ז', email: 'דוא״ל' });
  assert.equal(map.first_name.source_reference, 'a');
});

test("a parent's column never fills the client's field, and the other way round", () => {
  const sources = [file('a', ['שם פרטי', 'טלפון הורה'])];
  assert.deepEqual(columns(suggestFieldMap('customer', sources)), { first_name: 'שם פרטי' });
  assert.deepEqual(columns(suggestFieldMap('guardian', sources)), { guardian_phone: 'טלפון הורה' });
});

test('two columns that fit one field leave it for a person', () => {
  assert.deepEqual(suggestFieldMap('customer', [file('a', ['טלפון', 'נייד'])]), {});
});

test('the columns come from one file only', () => {
  const map = suggestFieldMap('customer', [file('a', ['טלפון']), file('b', ['שם פרטי', 'שם משפחה'])]);
  assert.deepEqual(new Set(Object.values(map).map((source) => source.source_reference)), new Set(['b']));
});

test('an area without known names gets no suggestion', () => {
  assert.deepEqual(suggestFieldMap('lesson', [file('a', ['שם פרטי'])]), {});
});
