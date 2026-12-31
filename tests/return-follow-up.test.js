import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { batchLessonsToCreate, describeReturnFollowUp, readCreatedLessons } from '../src/features/students/utils/return-follow-up.js';

const base = { template_id: 'template-1', time: '16:00', service_name: 'רכיבה', instructor_name: 'דנה לוי' };

describe('regular lessons that did not come back with a returning student', () => {
  it('nothing to show when everything came back, or the save changed no status', () => {
    assert.deepEqual(describeReturnFollowUp(null), []);
    assert.deepEqual(describeReturnFollowUp({ conflicts: [], missing_template_dates: [] }), []);
  });

  it('lists the regular places that ended when the client left', () => {
    const groups = describeReturnFollowUp({
      lost_places: [
        { template_id: 't1', reason: 'taken', day_of_week: 'monday', time: '10:00', service_name: 'רכיבה' },
        { template_id: 't2', reason: 'left', day_of_week: 'tuesday', time: '12:00', service_name: 'רכיבה' },
      ],
    });
    assert.deepEqual(groups.map((group) => [group.title, group.dates]), [['רכיבה · יום שני · 10:00', []], ['רכיבה · יום שלישי · 12:00', []]]);
    assert.match(groups[0].reason, /ניתן בינתיים/);
    assert.match(groups[1].reason, /התפנה בעזיבה/);
  });

  it('groups the dates of one regular lesson and reason, and links each date to the calendar', () => {
    const groups = describeReturnFollowUp({
      conflicts: [
        { ...base, reason: 'group_full', date: '2027-01-12', lesson_instance_id: 'lesson-2', participant_count: 4, max_students: 4 },
        { ...base, reason: 'group_full', date: '2027-01-05', lesson_instance_id: 'lesson-1', participant_count: 4, max_students: 4 },
      ],
      missing_template_dates: [{ ...base, reason: 'instructor_busy', date: '2027-01-19' }],
    });
    assert.deepEqual(groups.map(({ title, reason, dates }) => ({ title, reason, dates })), [
      {
        title: 'רכיבה · 16:00 · דנה לוי',
        reason: 'הקבוצה מלאה (4 מתוך 4).',
        dates: [
          { date: '2027-01-05', to: '/calendar?date=2027-01-05&lesson=lesson-1' },
          { date: '2027-01-12', to: '/calendar?date=2027-01-12&lesson=lesson-2' },
        ],
      },
      {
        title: 'רכיבה · 16:00 · דנה לוי',
        reason: 'יש למדריך שיעור אחר באותו זמן.',
        dates: [{ date: '2027-01-19', to: '/calendar?date=2027-01-19' }],
      },
    ]);
  });

  it('a full group with no stored limit does not show a number', () => {
    const [group] = describeReturnFollowUp({ conflicts: [{ ...base, reason: 'group_full', date: '2027-01-05', max_students: null }] });
    assert.equal(group.reason, 'הקבוצה מלאה.');
  });
});

describe('adding the missing lessons from the list', () => {
  const lesson = (target_date, template_id = 'template-1') => ({ template_id, target_date });

  it('only a date whose lesson was never created can be added', () => {
    const groups = describeReturnFollowUp({
      missing_template_dates: [{ ...base, reason: 'not_generated', date: '2027-01-05' }, { ...base, reason: 'instructor_busy', date: '2027-01-12' }],
    });
    assert.deepEqual(groups.map((group) => group.dates[0].create), [lesson('2027-01-05'), undefined]);
  });

  it('splits the dates into calls of at most 31 days', () => {
    assert.deepEqual(batchLessonsToCreate([]), []);
    assert.deepEqual(
      batchLessonsToCreate([lesson('2027-02-05'), lesson('2027-01-05'), lesson('2027-02-04')]),
      [[lesson('2027-01-05'), lesson('2027-02-04')], [lesson('2027-02-05')]],
    );
  });

  it('says which lessons are in the calendar now, and why each other one is not', () => {
    const items = [lesson('2027-01-05'), lesson('2027-01-12'), lesson('2027-01-19'), lesson('2027-01-26')];
    const { done, failed } = readCreatedLessons(items, {
      applied: { createdInstances: [items[0]] },
      skipped_existing: [items[1]],
      actionable_issues: [{ retry_item: items[2], message: 'יש חופשה' }, { retry_item: null, message: 'x' }],
    });
    assert.deepEqual(done, ['template-1|2027-01-05', 'template-1|2027-01-12']);
    assert.deepEqual([...failed.keys()], ['template-1|2027-01-19', 'template-1|2027-01-26']);
    assert.equal(failed.get('template-1|2027-01-19'), 'יש חופשה');
  });
});
