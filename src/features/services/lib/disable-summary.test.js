import test from 'node:test';
import assert from 'node:assert/strict';
import { describeServiceDisabling } from './disable-summary.js';

const NONE = { weekly_lessons: 0, weekly_students: 0, scheduled_lessons: 0, waiting: 0 };

test('each thing that uses the service gets its own line, with its number and the last lesson', () => {
  const lines = describeServiceDisabling({ weekly_lessons: 12, weekly_students: 14, scheduled_lessons: 31, waiting: 3 }, '2027-01-14');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^12 שיעורים קבועים \(14 תלמידים\)/);
  assert.match(lines[1], /^31 שיעורים .*14/);
  assert.match(lines[2], /^3 פניות/);
});

test('one is said in words, and what does not exist is not mentioned', () => {
  assert.deepEqual(describeServiceDisabling({ ...NONE, scheduled_lessons: 1 }), ['שיעור אחד שכבר ביומן יתקיים כרגיל.']);
  assert.deepEqual(describeServiceDisabling(NONE), ['אין שיעורים או ממתינים לשירות הזה.']);
});
