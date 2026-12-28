import test from 'node:test';
import assert from 'node:assert/strict';

import { ageOn, isPlausibleBirthDate } from './birth-date.js';
import { coerceBirthDate } from './student-validation.js';

test('the age changes on the birthday itself, not a day around it', () => {
  assert.equal(ageOn('2011-04-13', '2026-04-12'), 14);
  assert.equal(ageOn('2011-04-13', '2026-04-13'), 15);
  assert.equal(ageOn('2012-02-29', '2026-02-28'), 13);
  assert.equal(ageOn('2026-12-25', '2026-12-25'), 0);
  assert.equal(ageOn(null, '2026-12-25'), null);
});

test('a date in the future or before 1900 is not a birth date', () => {
  assert.equal(isPlausibleBirthDate('2026-12-26', '2026-12-25'), false);
  assert.equal(isPlausibleBirthDate('0201-04-13', '2026-12-25'), false);
  assert.equal(isPlausibleBirthDate('2026-12-25', '2026-12-25'), true);
});

test('the API takes an empty birth date, and refuses an impossible or a mistyped one', () => {
  assert.deepEqual(coerceBirthDate(''), { value: null, valid: true });
  assert.deepEqual(coerceBirthDate(' 2011-04-13 '), { value: '2011-04-13', valid: true });
  for (const wrong of ['2011-02-31', '13/04/2011', '0011-04-13', '2999-01-01', 5]) {
    assert.equal(coerceBirthDate(wrong).valid, false, String(wrong));
  }
});
