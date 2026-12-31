import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addInstructorsOfLessons, buildShortInstructorNames } from './calendarWorkspace.js';

test('a deactivated instructor who still has lessons keeps a column', () => {
  const active = [{ id: 'dana', full_name: 'דנה לוי', service_capabilities: [{}] }];
  const lessons = [
    { instructor_employee_id: 'dana', instructor: { id: 'dana', first_name: 'דנה' } },
    { instructor_employee_id: 'yossi', instructor: { id: 'yossi', first_name: 'יוסי', middle_name: null, last_name: 'כהן' } },
    { instructor_employee_id: 'yossi', instructor: { id: 'yossi', first_name: 'יוסי', last_name: 'כהן' } },
  ];
  const result = addInstructorsOfLessons(active, lessons);
  assert.deepEqual(result.map((row) => row.full_name), ['דנה לוי', 'יוסי כהן']);
  assert.equal(result[0], active[0]);
  assert.equal(addInstructorsOfLessons(active, lessons.slice(0, 1)), active);
});

test('a narrow column shows the first name, and tells apart two instructors who share it', () => {
  const names = (...people) => [...buildShortInstructorNames(people.map(([first_name, last_name], index) => ({ id: index, first_name, last_name }))).values()];
  assert.deepEqual(names(['דנה', 'לוי'], ['יוסי', 'כהן']), ['דנה', 'יוסי']);
  assert.deepEqual(names(['דנה', 'לוי'], ['דנה', 'כהן'], ['יוסי', 'כהן']), ["דנה ל'", "דנה כ'", 'יוסי']);
  assert.deepEqual(names(['דנה', 'לוי'], ['דנה', 'לביא']), ["דנה לו'", "דנה לב'"]);
  assert.deepEqual(names(['מדריך', '1'], ['מדריך', '2']), ['מדריך 1', 'מדריך 2']);
  assert.deepEqual(names(['דנה', ''], ['דנה', 'לוי']), ['דנה', "דנה ל'"]);
  assert.deepEqual([...buildShortInstructorNames([{ id: 'a', full_name: 'דנה לוי' }]).values()], ['דנה']);
});
