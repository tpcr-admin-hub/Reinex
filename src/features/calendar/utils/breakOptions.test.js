import assert from 'node:assert/strict';
import test from 'node:test';
import { breakOverLessonsText, breakTypeLabel, customDurationText } from './breakOptions.js';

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

test('a break saved on lessons says which hours they take', () => {
  assert.equal(breakOverLessonsText({ overlapping_lesson_hours: [] }), '');
  assert.equal(breakOverLessonsText(null), '');
  assert.match(breakOverLessonsText({ overlapping_lesson_hours: ['10:00–11:00'] }), /שיעור בזמן הזה \(10:00–11:00\)/);
  assert.match(breakOverLessonsText({ overlapping_lesson_hours: ['10:00–10:30', '10:30–11:00'] }), /2 שיעורים/);
});
