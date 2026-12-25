/**
 * Who may read and change weekly templates (api/lesson-templates), against a local Supabase stack:
 * an instructor reads only the templates of their own students, and inside them only their own
 * students' details; every id in a write belongs to the org of the request.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/template-access.test.js
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import lessonTemplatesHandler from '../../api/lesson-templates/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import {
  admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents, seedTemplates,
} from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

describe('weekly template access', () => {
  let org;
  let otherOrg;
  let instructor;
  let mine;
  let shared;
  let theirs;
  let otherOrgStudent;

  before(async () => {
    org = await seedOrg('access', { instructors: 2 });
    otherOrg = await seedOrg('access-other');
    [otherOrgStudent] = await seedStudents(otherOrg, 1);
    instructor = await seedMember(org.orgId, 'instructor', 'member');
    const { error } = await admin.from('Employees').update({ user_id: instructor.userId }).eq('id', org.employeeIds[0]);
    if (error) throw error;

    [mine, shared, theirs] = await seedStudents(org, 3);
    const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'הורה', last_name: 'בדיקה', phone: '0500000000' }]);
    await insertRows('client_guardians', [mine, shared, theirs].map((student) => ({
      org_id: org.orgId, client_profile_id: student.clientProfileId, guardian_id: guardian.id, relationship: 'mother', is_primary: true,
    })));
    await seedTemplates(org, [
      { day: 'monday', time: '09:00', students: [mine] },
      { day: 'monday', time: '10:00', students: [shared] },
      // Another instructor's group: one of my students with a student who is not mine.
      { day: 'tuesday', time: '09:00', students: [shared, theirs], employeeId: org.employeeIds[1] },
    ]);
  });

  const read = (student) => call(lessonTemplatesHandler, org, {
    method: 'GET', query: { student_id: student.studentId }, as: instructor,
  });

  it('an instructor reads the templates and guardian contact of their own student', async () => {
    const result = await read(mine);
    assertStatus(result, 200);
    assert.equal(result.body.length, 1);
    assert.equal(result.body[0].participants[0].student.primary_guardian.phone, '0500000000');
  });

  it('another instructor\'s student is refused', async () => {
    const result = await read(theirs);
    assertStatus(result, 403);
    assert.equal(result.body.message, 'student_not_assigned_to_user');
  });

  it('in a group shown to an instructor, only their own students are listed', async () => {
    const result = await read(shared);
    assertStatus(result, 200);
    assert.equal(result.body.length, 2);
    assert.ok(result.body.every((template) => template.participants.every((entry) => entry.student_id === shared.studentId)));
  });

  const newTemplate = (extra) => ({
    instructor_employee_id: org.employeeIds[0], service_id: org.serviceId,
    day_of_week: 'thursday', time_of_day: '12:00', valid_from: '2027-01-01', ...extra,
  });

  it('a template is not created with a student, client, instructor or service of another org', async () => {
    const attempts = [
      [{ student_ids: [otherOrgStudent.studentId] }, 'invalid_student_id'],
      [{ student_ids: [mine.studentId, otherOrgStudent.studentId] }, 'invalid_student_id'],
      [{ student_ids: [mine.studentId, 'not-an-id'] }, 'invalid_student_id'],
      [{ student_id: otherOrgStudent.studentId }, 'invalid_student_id'],
      [{ client_profile_id: otherOrgStudent.clientProfileId }, 'invalid_student_id'],
      [{ student_ids: [mine.studentId], instructor_employee_id: otherOrg.employeeId }, 'missing_instructor_service_capability'],
      [{ student_ids: [mine.studentId], service_id: otherOrg.serviceId }, 'invalid_service_id'],
    ];
    for (const [extra, message] of attempts) {
      const result = await call(lessonTemplatesHandler, org, { body: newTemplate(extra) });
      assert.ok(result.status >= 400 && result.status < 500, `${JSON.stringify(extra)} -> ${result.status}`);
      assert.equal(result.body.message, message, JSON.stringify(extra));
    }
    assert.equal((await readRows('lesson_templates', org.orgId)).length, 3);
  });

  it('a student of another org is not added to a template, and another org\'s template is not found', async () => {
    const [template] = await readRows('lesson_templates', org.orgId);
    const added = await call(lessonTemplatesHandler, org, {
      method: 'PUT', bindingData: { templateId: template.id }, body: { add_student_ids: [otherOrgStudent.studentId] },
    });
    assertStatus(added, 400);
    assert.equal(added.body.message, 'invalid_student_id');
    const foreign = await call(lessonTemplatesHandler, otherOrg, {
      method: 'PUT', bindingData: { templateId: template.id }, body: { time_of_day: '15:00' },
    });
    assertStatus(foreign, 404);
    assert.equal((await readRows('lesson_template_participants', org.orgId)).length, 4);
  });
});
