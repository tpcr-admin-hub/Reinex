import assert from 'node:assert/strict';
import test from 'node:test';
import { breakTypeLabel, customDurationText } from './breakOptions.js';

test('only a length that is not offered fills the free field', () => {
  assert.equal(customDurationText('30'), '');
  assert.equal(customDurationText(150), '150');
  assert.equal(customDurationText(''), '');
  assert.equal(customDurationText(null), '');
});

test('an unknown break type is a break', () => {
  assert.equal(breakTypeLabel('meeting'), 'פגישה');
  assert.equal(breakTypeLabel('other'), 'הפסקה');
  assert.equal(breakTypeLabel(undefined), 'הפסקה');
});
