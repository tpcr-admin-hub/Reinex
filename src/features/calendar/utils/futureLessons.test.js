import assert from 'node:assert/strict';
import test from 'node:test';

import { describeNotJoinedLessons } from './futureLessons.js';

test('the lessons a student could not enter are named by date and reason', () => {
  const text = describeNotJoinedLessons({
    not_joined: [
      { datetime_start: '2027-06-07T07:00:00Z', reason: 'already_participant' },
      { datetime_start: '2027-06-14T07:00:00Z', reason: 'group_full' },
      { datetime_start: '2027-06-20T22:30:00Z', reason: 'student_overlap' },
    ],
  });
  assert.match(text, /14\.6 \(השיעור מלא\), 21\.6 \(חפיפה עם שיעור אחר\)\.$/);
  assert.doesNotMatch(text, /7\.6|already_participant/);
});

test('nothing is said when the student entered every lesson', () => {
  assert.equal(describeNotJoinedLessons({ not_joined: [] }), '');
  assert.equal(describeNotJoinedLessons({ not_joined: [{ datetime_start: '2027-06-07T07:00:00Z', reason: 'already_participant' }] }), '');
  assert.equal(describeNotJoinedLessons(undefined), '');
});
