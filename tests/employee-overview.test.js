import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { accountIdentityDiffers, availabilityFacts, countLessons, employeeWorkLabel, employmentScopeText, splitLessons, workingDaysText } from '../src/components/settings/employee-management/employee-overview.js';

describe('what an employee does', () => {
  it('names the lessons and the office or management role together', () => {
    assert.equal(employeeWorkLabel(true, 'member'), 'מדריך/ה');
    assert.equal(employeeWorkLabel(true, undefined), 'מדריך/ה');
    assert.equal(employeeWorkLabel(true, 'office'), 'מדריך/ה ומשרד');
    assert.equal(employeeWorkLabel(true, 'owner'), 'מדריך/ה וניהול');
    assert.equal(employeeWorkLabel(false, 'office'), 'עובד/ת משרד');
    assert.equal(employeeWorkLabel(false, 'admin'), 'ניהול');
  });
});

describe('the identity number of the card and of the account', () => {
  it('differ when the card misses it or holds another one, and not over leading zeros', () => {
    assert.equal(accountIdentityDiffers({ identity_number: null, account_identity_number: '10004' }), true);
    assert.equal(accountIdentityDiffers({ identity_number: '10005', account_identity_number: '10004' }), true);
    assert.equal(accountIdentityDiffers({ identity_number: '10004', account_identity_number: '0010004' }), false);
    assert.equal(accountIdentityDiffers({ identity_number: '10004', account_identity_number: null }), false);
  });
});

describe('the availability facts of the employee overview', () => {
  it('lists the working days in week order, from an array or { days }', () => {
    assert.equal(workingDaysText([3, 0, 1]), 'ראשון, שני, רביעי');
    assert.equal(workingDaysText({ days: [2, 2, 4] }), 'שלישי, חמישי');
    assert.equal(workingDaysText([]), '');
    assert.equal(workingDaysText(null), '');
  });

  it('names the employment scope, keeps an unknown one as typed, and is empty when not set', () => {
    assert.equal(employmentScopeText('hourly'), 'שעתי');
    assert.equal(employmentScopeText('global'), 'גלובלי');
    assert.equal(employmentScopeText('משרה חלקית'), 'משרה חלקית');
    assert.equal(employmentScopeText(null), '');
    assert.equal(employmentScopeText('  '), '');
  });

  it('shows only what is set: both, one, or nothing', () => {
    assert.deepEqual(availabilityFacts({ working_days: [0, 1], employment_scope: 'hourly' }).map((fact) => [fact.label, fact.value]), [
      ['ימי עבודה', 'ראשון, שני'],
      ['היקף העסקה', 'שעתי'],
    ]);
    assert.deepEqual(availabilityFacts({ working_days: [], employment_scope: 'hourly' }).map((fact) => fact.key), ['employment_scope']);
    assert.deepEqual(availabilityFacts({ working_days: [5] }).map((fact) => fact.key), ['working_days']);
    assert.deepEqual(availabilityFacts({ working_days: null, employment_scope: null }), []);
    assert.deepEqual(availabilityFacts(null), []);
  });
});

it('the lessons of the week include those already marked, and not the cancelled ones', () => {
  const lesson = (status, id) => ({ status, instructor_employee_id: id });
  const { total, byEmployee } = countLessons([lesson('completed', 'a'), lesson('scheduled', 'a'), lesson('cancelled', 'a'), lesson('scheduled', 'b')]);
  assert.equal(total, 3);
  assert.deepEqual([...byEmployee], [['a', 2], ['b', 1]]);
});

it('a lesson that started and was not marked is a past one that waits, and no lesson is lost or counted twice', () => {
  const now = new Date('2026-12-29T10:00:00Z');
  const lesson = (id, status, start, participants = []) => ({ id, status, datetime_start: start, participants });
  const { upcoming, past, waiting } = splitLessons([
    lesson('yesterday', 'scheduled', '2026-12-28T09:00:00Z'),
    lesson('this morning', 'scheduled', '2026-12-29T09:00:00Z'),
    lesson('this afternoon', 'scheduled', '2026-12-29T14:00:00Z'),
    lesson('held', 'completed', '2026-12-27T09:00:00Z'),
    lesson('absent', 'completed', '2026-12-26T09:00:00Z', [{ participant_status: 'no_show' }]),
    lesson('cancelled', 'cancelled', '2026-12-25T09:00:00Z'),
  ], now);
  assert.deepEqual(upcoming.map(({ id }) => id), ['this afternoon']);
  assert.deepEqual(past.map(({ id }) => id), ['yesterday', 'this morning', 'held', 'absent']);
  assert.equal(waiting, 2);
});
