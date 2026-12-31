/**
 * A disabled service, against a real database (local Supabase stack): what the question before the
 * disabling counts, that its weekly lessons stay and can be changed or ended, and that the waiting
 * list neither offers it nor takes new people for it.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import lessonTemplates from '../../api/lesson-templates/index.js';
import services from '../../api/services/index.js';
import waitingList from '../../api/waiting-list/index.js';
import waitingListMatches from '../../api/waiting-list-matches/index.js';
import waitingListSuggestions from '../../api/waiting-list-suggestions/index.js';
import { admin, assertStatus, call, cleanup, insertRows, seedMember, seedOrg, seedStudents, seedTemplates } from './calendar-fixture.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysFromNow = (days) => new Date(Date.now() + days * DAY_MS).toISOString();
let org;
let students;
let templates;
let waitingEntry;

const usage = (as = org) => call(services, org, { method: 'GET', bindingData: { serviceId: org.serviceId }, query: { view: 'usage' }, as });

before(async () => {
  org = await seedOrg('disabled');
  students = await seedStudents(org, 4);
  templates = await seedTemplates(org, [
    { day: 'monday', time: '10:00', students: [students[0], students[1]] },
    { day: 'tuesday', time: '10:00', students: [students[0]] },
    { day: 'wednesday', time: '10:00', students: [students[2]] },
  ]);
  const { error } = await admin.from('lesson_templates').update({ valid_until: '2026-02-01' }).eq('id', templates[2].id);
  if (error) throw error;
  await insertRows('lesson_instances', [[-7, 'scheduled'], [3, 'scheduled'], [10, 'scheduled'], [12, 'cancelled']].map(([days, status]) => ({
    org_id: org.orgId, service_id: org.serviceId, instructor_employee_id: org.employeeId, duration_minutes: 45,
    datetime_start: daysFromNow(days), status, created_source: 'one_time',
  })));
  [waitingEntry] = await insertRows('waiting_list_entries', [{
    org_id: org.orgId, client_profile_id: students[3].clientProfileId, desired_service_id: org.serviceId, status: 'open',
  }]);
});

after(() => cleanupTestOrgs(cleanup));

test('the question counts the weekly lessons that did not end, the lessons ahead and who waits', async () => {
  const answer = await usage();
  assertStatus(answer, 200);
  const { last_lesson_at: last, ...counts } = answer.body;
  assert.deepEqual(counts, { weekly_lessons: 2, weekly_students: 2, scheduled_lessons: 2, waiting: 1 });
  assert.ok(Math.abs(Date.parse(last) - (Date.now() + 10 * DAY_MS)) < DAY_MS);

  assertStatus(await usage(await seedMember(org.orgId, 'disabled-office', 'office')), 403);
});

test('after the disabling the weekly lessons stay, are marked, and can still be changed', async () => {
  const matchable = async () => {
    const matches = await call(waitingListMatches, org, { method: 'GET' });
    assertStatus(matches, 200);
    return matches.body.summary.total_matchable_entries;
  };
  assert.equal(await matchable(), 1);
  const placed = await call(waitingListSuggestions, org, { method: 'GET', query: { entry_id: waitingEntry.id } });
  assertStatus(placed, 200);
  assert.ok(placed.body.suggestions.some((row) => row.mode === 'clear_space'), 'a new weekly lesson is in the one list');

  assertStatus(await call(services, org, {
    method: 'PUT', bindingData: { serviceId: org.serviceId }, body: { is_active: false, expected: { is_active: true } },
  }), 200);

  const listed = await call(lessonTemplates, org, { method: 'GET' });
  assertStatus(listed, 200);
  const mine = listed.body.filter((template) => [templates[0].id, templates[1].id].includes(template.id));
  assert.deepEqual(mine.map((template) => [template.is_active, template.service.is_active]), [[true, false], [true, false]]);

  assertStatus(await call(lessonTemplates, org, {
    method: 'PUT', bindingData: { templateId: templates[1].id, id: templates[1].id }, body: { id: templates[1].id, time_of_day: '11:00' },
  }), 200);
  assert.equal(await matchable(), 0);
});

test('nobody starts waiting for a disabled service, and who waits already keeps their entry', async () => {
  const create = await call(waitingList, org, { body: { client_profile_id: students[2].clientProfileId, desired_service_id: org.serviceId } });
  assert.deepEqual([create.status, create.body.message], [409, 'service_inactive']);

  const suggestions = await call(waitingListSuggestions, org, { method: 'GET', bindingData: { entryId: waitingEntry.id, id: waitingEntry.id }, query: { entry_id: waitingEntry.id } });
  assertStatus(suggestions, 200);
  assert.equal(suggestions.body.blocking_reason, 'service_inactive');

  const edit = (body) => call(waitingList, org, { method: 'PUT', bindingData: { entryId: waitingEntry.id, id: waitingEntry.id }, body });
  assertStatus(await edit({ desired_service_id: org.serviceId, notes: 'עודכן' }), 200);
  const [other] = await insertRows('Services', [{ org_id: org.orgId, name: 'שירות אחר שהושבת', duration_minutes: 45, is_active: false }]);
  const moved = await edit({ desired_service_id: other.id });
  assert.deepEqual([moved.status, moved.body.message], [409, 'service_inactive']);
});
