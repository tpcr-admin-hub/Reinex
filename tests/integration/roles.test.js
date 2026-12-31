/* eslint-env node */
/**
 * What an instructor, the office and an admin may do (docs/product/roles-and-permissions.md), against a
 * real local Supabase: which students an instructor sees, that no answer to an instructor carries
 * money, and what the office manages.
 *
 * How to run: docs/project-rules/tests-catalog.md. Every org and user it creates is removed at the end.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

import attendance from '../../api/calendar-attendance/index.js';
import calendar from '../../api/calendar/index.js';
import billing from '../../api/billing/index.js';
import directory from '../../api/directory/index.js';
import calendarInstructors from '../../api/calendar-instructors/index.js';
import employeeActivity from '../../api/employee-activity/index.js';
import employeeLeave from '../../api/employee-leave/index.js';
import forms from '../../api/forms/index.js';
import importWorkspaces from '../../api/import-workspaces/index.js';
import hmoAuthorizations from '../../api/hmo-authorizations/index.js';
import instructorBreaks from '../../api/instructor-breaks/index.js';
import instructors from '../../api/instructors/index.js';
import lessonInstances from '../../api/lesson-instances/index.js';
import lessonTemplates from '../../api/lesson-templates/index.js';
import medicalProviders from '../../api/settings-medical-providers/index.js';
import payroll from '../../api/payroll/index.js';
import services from '../../api/services/index.js';
import settings from '../../api/settings/index.js';
import studentsList from '../../api/students-list/index.js';
import studentsSearch from '../../api/students-search/index.js';
import { addDays, todayKey } from '../../api/_shared/local-time.js';
import { SINGLE_LESSON_VISIBLE_DAYS } from '../../api/_shared/instructor-student-scope.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, assertStatus, call, cleanup, insertRows, seedMember, seedOrg, seedStudents, seedTemplates } from './calendar-fixture.js';

const DAY = 24 * 60 * 60 * 1000;
const MONEY_FIELD = /price|charge|agorot|rate(_|$)|payment|hmo|pay_method|salary|billing/i;
const today = () => todayKey();

let org;
let teacher;
let office;
let assigned;
let single;
let past;
let hidden;
let hiddenLesson;

after(() => cleanupTestOrgs(cleanup));

/** The names of the fields that hold money, anywhere in an answer. */
function moneyFields(value, path = '') {
  if (Array.isArray(value)) return value.flatMap((entry) => moneyFields(entry, `${path}[]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => [
    ...(MONEY_FIELD.test(key) && entry !== null && !(Array.isArray(entry) && entry.length === 0) ? [`${path}.${key}`] : []),
    ...moneyFields(entry, `${path}.${key}`),
  ]);
}

async function seedLesson(student, daysFromNow, { hour = 8, status = 'scheduled' } = {}) {
  const start = new Date(Date.now() + daysFromNow * DAY);
  start.setUTCHours(hour, 0, 0, 0);
  const [lesson] = await insertRows('lesson_instances', [{
    org_id: org.orgId, instructor_employee_id: org.employeeId, service_id: org.serviceId,
    datetime_start: start.toISOString(), duration_minutes: 45, status, created_source: 'one_time',
  }]);
  const [participant] = await insertRows('lesson_participants', [{
    org_id: org.orgId, lesson_instance_id: lesson.id, student_id: student.studentId, client_profile_id: student.clientProfileId,
    participant_status: 'scheduled', agreed_price_agorot: 12300, metadata: { notes: 'הערה', instructor_compensation: { decision: 'unknown' } },
  }]);
  return { lesson, participant };
}

before(async () => {
  org = await seedOrg('roles', { instructors: 2 });
  teacher = await seedMember(org.orgId, 'roles-teacher', 'member');
  office = await seedMember(org.orgId, 'roles-office', 'office');
  await admin.from('Employees').update({ user_id: teacher.userId }).eq('id', org.employeeId);
  [assigned, single, past, hidden] = await seedStudents(org, 4);
  await admin.from('students').update({ special_rate: 90 }).eq('org_id', org.orgId);
  await seedTemplates(org, [
    { day: 'sunday', time: '09:00', students: [assigned] },
    { day: 'monday', time: '09:00', students: [hidden], employeeId: org.employeeIds[1] },
  ]);
  await seedLesson(single, 3);
  await seedLesson(past, -(SINGLE_LESSON_VISIBLE_DAYS + 2));
  ({ lesson: hiddenLesson } = await seedLesson(hidden, 5, { status: 'cancelled' }));
});

describe('the students an instructor sees', () => {
  const expected = () => [assigned.studentId, single.studentId].sort();
  const rows = (body) => (Array.isArray(body) ? body : body.students || body.items || body.data || []);

  it('are those of their templates and of their single lessons, until some days after the lesson', async () => {
    for (const handler of [studentsList, studentsSearch]) {
      const result = await call(handler, org, { method: 'GET', as: teacher, query: { status: 'active', q: 'תלמיד', search: 'תלמיד' } });
      assertStatus(result, 200);
      assert.deepEqual(rows(result.body).map((row) => row.id).sort(), expected());
      assert.deepEqual(moneyFields(result.body), []);
    }
    const all = await call(studentsList, org, { method: 'GET', as: office, query: { status: 'active' } });
    assert.equal(rows(all.body).length, 4);
  });

  it('are read, not changed', async () => {
    const body = { first_name: 'שם', last_name: 'חדש' };
    assertStatus(await call(studentsList, org, { method: 'PUT', as: teacher, bindingData: { studentId: assigned.studentId }, body }), 403);
    assertStatus(await call(studentsList, org, { method: 'POST', as: teacher, body }), 403);
  });
});

describe('an instructor and the team', () => {
  it('sees names of colleagues, not their contact details or the invitations', async () => {
    await admin.from('Employees').update({ email: 'colleague@example.test', phone: '0509998877' }).eq('id', org.employeeIds[1]);
    await insertRows('org_invitations', [{ org_id: org.orgId, email: 'invited@example.test', invited_by: office.userId, status: 'pending', token: crypto.randomUUID(), expires_at: new Date(Date.now() + DAY).toISOString() }]);
    const own = (await call(directory, org, { method: 'GET', as: teacher, query: { orgId: org.orgId } })).body;
    assert.deepEqual([own.members.map((member) => member.user_id), own.invitations], [[teacher.userId], []]);
    const team = (await call(directory, org, { method: 'GET', as: office, query: { orgId: org.orgId } })).body;
    assert.ok(team.members.length >= 2 && team.invitations.length === 1);
    for (const handler of [calendarInstructors, instructors]) {
      const text = JSON.stringify((await call(handler, org, { method: 'GET', as: teacher })).body);
      assert.ok(!text.includes('colleague@example.test') && !text.includes('0509998877'), text.slice(0, 300));
    }
  });
});

describe('what is important to know in a lesson', () => {
  const notesIn = async (as) => {
    const range = { start_date: addDays(todayKey(), -60), end_date: addDays(todayKey(), 10) };
    const { body } = await call(calendar, org, { method: 'GET', as, query: range });
    return JSON.stringify(body);
  };

  it('is written by the office and read in the lesson, by whoever gives it', async () => {
    const write = (student, safetyNote, as = office) => call(studentsList, org, {
      method: 'PUT', as, bindingData: { studentId: student.studentId }, body: { safety_note: safetyNote },
    });
    assertStatus(await write(single, 'אלרגיה לדבורים'), 200);
    assertStatus(await write(hidden, 'משאף בתיק'), 200);
    assertStatus(await write(single, 'א'.repeat(201)), 400);
    assertStatus(await write(single, 'שונה', teacher), 403);

    await admin.from('lesson_instances').update({ instructor_employee_id: org.employeeIds[1] })
      .eq('org_id', org.orgId).eq('id', hiddenLesson.id);
    const forTeacher = await notesIn(teacher);
    assert.ok(forTeacher.includes('אלרגיה לדבורים') && !forTeacher.includes('משאף בתיק'));
    const forOffice = await notesIn(office);
    assert.ok(forOffice.includes('אלרגיה לדבורים') && forOffice.includes('משאף בתיק'));
  });
});

describe('an absence that an instructor marks', () => {
  it('keeps their note and waits for the office until someone there handles it', async () => {
    const { lesson, participant } = await seedLesson(assigned, -1);
    const mark = (as, extra = {}) => call(attendance, org, { as, body: { instance_id: lesson.id, participant_id: participant.id, participant_status: 'no_show', ...extra } });
    const seen = async (as) => {
      const day = addDays(todayKey(), -1);
      const { body } = await call(calendar, org, { method: 'GET', as, query: { start_date: addDays(day, -1), end_date: todayKey() } });
      return (Array.isArray(body) ? body : body.instances).find((row) => row.id === lesson.id).participants[0];
    };
    assertStatus(await mark(teacher, { participant_status: 'cancelled_student' }), 403);
    assertStatus(await mark(teacher, { notes: 'חיכינו רבע שעה' }), 200);
    const waiting = await seen(office);
    assert.deepEqual([waiting.absence_awaits_office, waiting.metadata.notes], [true, 'חיכינו רבע שעה']);
    const own = await seen(teacher);
    assert.deepEqual(['absence_awaits_office' in own, 'charge_waived_at' in own, own.mark_closed_by_office], [false, false, false]);
    assertStatus(await mark(office), 200);
    const handled = await seen(office);
    assert.deepEqual([handled.absence_awaits_office, handled.participant_status, handled.metadata.notes], [false, 'no_show', 'חיכינו רבע שעה']);

    // Handled: the instructor no longer changes it, until the office sends it back to unmarked.
    assert.equal((await seen(teacher)).mark_closed_by_office, true);
    for (const participant_status of ['attended', 'scheduled', 'no_show']) {
      const refused = await mark(teacher, { participant_status });
      assert.deepEqual([refused.status, refused.body.code], [403, 'mark_handled_by_the_office'], participant_status);
    }
    assertStatus(await mark(office, { participant_status: 'scheduled' }), 200);
    assertStatus(await mark(teacher, { participant_status: 'attended' }), 200);
  });
});

describe('an instructor and money', () => {
  it('no answer of the schedule, the services or the settings carries money', async () => {
    const range = { start_date: addDays(todayKey(), -60), end_date: addDays(todayKey(), 10) };
    const reads = [
      [calendar, range], [lessonInstances, { date: addDays(todayKey(), 3) }], [lessonTemplates, { student_id: assigned.studentId }], [services, {}],
      [calendarInstructors, {}], [medicalProviders, {}],
      [employeeLeave, { employee_id: org.employeeId, start_date: range.start_date, end_date: range.end_date }],
      [settings, { keys: 'billing_policy,leave_pay_policy' }],
    ];
    const found = [];
    for (const [handler, query] of reads) {
      const result = await call(handler, org, { method: 'GET', as: teacher, query });
      assert.equal(result.status, 200, `${reads.findIndex((read) => read[0] === handler)} ${JSON.stringify(result.body)}`);
      found.push(...moneyFields(result.body));
    }
    assert.deepEqual([...new Set(found)], []);
  });

  it('finance and pay are closed, their own pay too', async () => {
    const closed = [
      [payroll, { employee_id: org.employeeId, start_date: today(), end_date: today() }],
      [billing, { student_id: assigned.studentId }],
      [hmoAuthorizations, { student_id: assigned.studentId }],
    ];
    for (const [handler, query] of closed) assertStatus(await call(handler, org, { method: 'GET', as: teacher, query }), 403);
  });
});

describe('the office', () => {
  it('manages the schedule, the forms, the funds and the breaks', async () => {
    const lesson = { instructor_employee_id: org.employeeIds[1], service_id: org.serviceId, duration_minutes: 45, student_ids: [assigned.studentId] };
    const start = new Date(Date.now() + 6 * DAY);
    start.setUTCHours(12, 0, 0, 0);
    assertStatus(await call(calendar, org, { as: teacher, body: { ...lesson, instructor_employee_id: org.employeeId, datetime_start: start.toISOString() } }), 403);
    assertStatus(await call(calendar, org, { as: office, body: { ...lesson, datetime_start: start.toISOString() } }), 201);

    const breakBody = { instructor_employee_id: org.employeeId, datetime_start: new Date(start.getTime() + DAY).toISOString(), duration_minutes: 10 };
    assertStatus(await call(instructorBreaks, org, { as: teacher, body: breakBody }), 403);
    assert.ok((await call(instructorBreaks, org, { as: office, body: breakBody })).status < 300);

    for (const [handler, body] of [[forms, { name: 'טופס משרד' }], [medicalProviders, { name: 'קופה' }]]) {
      assertStatus(await call(handler, org, { as: teacher, body }), 403);
      const saved = await call(handler, org, { as: office, body });
      assert.ok(saved.status < 300, JSON.stringify(saved.body));
    }
  });

  it('sees and manages the whole team, and does not open or close accounts', async () => {
    const list = await call(instructors, org, { method: 'GET', as: office });
    assert.equal(list.body.length, 2, JSON.stringify(list.body).slice(0, 300));
    assert.equal((await call(calendarInstructors, org, { method: 'GET', as: office })).body.length, 2);
    assertStatus(await call(employeeActivity, org, { method: 'GET', as: office, query: { employee_id: org.employeeId } }), 200);

    const id = org.employeeIds[1];
    const change = (as, body) => call(instructors, org, { method: 'PUT', as, body: { id, ...body } });
    assertStatus(await change(office, { phone: '0501234567' }), 200);
    assertStatus(await change(teacher, { phone: '0501234567' }), 403);
    const created = await call(instructors, org, { as: office, body: { employee_id: `new-${Date.now()}`, first_name: 'עובד', employee_type: 'instructor' } });
    assert.ok(created.status < 300, JSON.stringify(created.body));

    assertStatus(await change(office, { is_active: false }), 403);
    const linked = { employee_id: `linked-${Date.now()}`, first_name: 'עובד', employee_type: 'instructor', user_id: teacher.userId };
    assert.equal((await call(instructors, org, { as: office, body: linked })).body.message, 'linking_an_account_requires_admin');
    assertStatus(await call(instructors, org, { method: 'DELETE', as: office, body: { id } }), 403);
  });

  it('leaves the services and the organisation settings to an admin', async () => {
    assertStatus(await call(services, org, { as: office, body: { name: 'שירות', duration_minutes: 30 } }), 403);
    assertStatus(await call(settings, org, { as: office, body: { settings: { leave_pay_policy: 'legal' } } }), 403);
  });

  it('leaves the imports to an admin, in every endpoint of the import', async () => {
    const names = readdirSync(new URL('../../api/', import.meta.url)).filter((name) => name.startsWith('import-'));
    assert.ok(names.length >= 11, names.join());
    for (const name of names) {
      const { default: handler } = await import(`../../api/${name}/index.js`);
      const input = { workspace_id: org.orgId, workspaceId: org.orgId, source_reference: 'a.csv', sourceReference: 'a.csv' };
      const result = await call(handler, org, { as: office, body: input, query: input, bindingData: { ...input, id: org.orgId } });
      assert.equal(result.status, 403, `${name}: ${JSON.stringify(result.body)}`);
    }
    const manager = await seedMember(org.orgId, 'roles-admin', 'admin');
    assertStatus(await call(importWorkspaces, org, { method: 'GET', as: manager }), 200);
  });
});
