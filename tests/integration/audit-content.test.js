/* eslint-env node */
/**
 * What the audit log says about people: a refused attempt to open a sensitive record is recorded, and
 * the entries of the waiting list, its intake form, a lesson, an employee, a document and a form hold
 * ids and field names, never the values.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import calendar from '../../api/calendar/index.js';
import calendarAttendance from '../../api/calendar-attendance/index.js';
import clientProfiles from '../../api/client-profiles/index.js';
import documents from '../../api/documents/index.js';
import documentsDownload from '../../api/documents-download/index.js';
import employeeLeave from '../../api/employee-leave/index.js';
import formBlocks from '../../api/form-blocks/index.js';
import guardians from '../../api/guardians/index.js';
import hmoAuthorizations from '../../api/hmo-authorizations/index.js';
import instructorBreaks from '../../api/instructor-breaks/index.js';
import instructors from '../../api/instructors/index.js';
import medicalProviders from '../../api/settings-medical-providers/index.js';
import services from '../../api/services/index.js';
import studentTags from '../../api/settings-student-tags/index.js';
import maintenanceExport from '../../api/students-maintenance-export/index.js';
import studentsList from '../../api/students-list/index.js';
import waitingList from '../../api/waiting-list/index.js';
import waitingListIntake from '../../api/waiting-list-intake/index.js';
import { addDays, todayKey } from '../../api/_shared/local-time.js';
import { OUTSIDER_REFUSALS_PER_HOUR } from '../../api/_shared/tenant-audit.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, seedMember, seedOrg, seedUser } from './students-fixture.js';

const IDENTITY = '000000018';
const PHONE = '0500000011';
const EMAIL = 'family@example.test';
const NOTE = 'הערה רגישה';
const NEW_NOTE = 'הערה אחרת';
const VALUES = [IDENTITY, '500000011', EMAIL, NOTE, NEW_NOTE, 'פלונית', 'אלמונית'];

let org;
let service;
let profile;
let student;

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('audit-content');
  [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה', duration_minutes: 45 }]);
  [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'תלמיד', last_name: 'בדיקה' }]);
  [student] = await insertRows('students', [{ org_id: org.orgId, client_profile_id: profile.id }]);
});

it('a refused attempt is in the audit log of the org for a member only, and limited for anyone else', async () => {
  const [document] = await insertRows('Documents', [{
    org_id: org.orgId, entity_type: 'student', entity_id: student.id, name: 'a.pdf', original_name: 'a.pdf', path: 'x/a.pdf',
  }]);
  const instructor = await seedMember(org, 'member', 'refused-instructor');
  const stranger = { ...(await seedUser('refused-stranger')), orgId: org.orgId };

  const attempts = [
    [studentsList, instructor, { params: { studentId: student.id } }, 'access.student.viewed.refused', student.id, 'forbidden'],
    [studentsList, stranger, { params: { studentId: student.id } }, 'access.student.viewed.refused', student.id, 'forbidden'],
    [clientProfiles, instructor, { params: { clientProfileId: profile.id } }, 'access.client_profile.viewed.refused', profile.id, 'forbidden'],
    [documentsDownload, instructor, { query: { document_id: document.id } }, 'access.document.downloaded.refused', document.id, 'permission_denied'],
    [documentsDownload, stranger, { query: { document_id: document.id } }, 'access.document.downloaded.refused', document.id, 'not_member'],
    [maintenanceExport, instructor, {}, 'access.students.exported.refused', null, 'forbidden'],
  ];
  for (const [handler, as, options, eventType, resourceId, reason] of attempts) {
    const answer = await call(handler, as, 'GET', options);
    assert.equal(answer.status, 403, explain(answer));
    const { data: rows } = await admin.from('audit_log').select('*').match({ actor_user_id: as.userId, event_type: eventType });
    const [orgId, metadata] = as === stranger ? [null, { requested_org_id: org.orgId }] : [org.orgId, null];
    assert.deepEqual(rows.map((row) => [row.org_id, row.resource_id, row.details, row.metadata]), [[orgId, resourceId, { reason }, metadata]], eventType);
  }

  for (let i = 0; i < OUTSIDER_REFUSALS_PER_HOUR + 2; i += 1) {
    assert.equal((await call(studentsList, stranger, 'GET', { params: { studentId: student.id } })).status, 403);
  }
  const { count } = await admin.from('audit_log').select('id', { count: 'exact', head: true }).eq('actor_user_id', stranger.userId);
  assert.equal(count, OUTSIDER_REFUSALS_PER_HOUR, 'a user outside the org leaves a few entries an hour');
});

/** Every audit row of these resource types, checked for the values above. */
async function auditOf(types) {
  const rows = (await rowsOf('audit_log', org.orgId)).filter((row) => types.includes(row.resource_type) && !row.event_type.startsWith('access.'));
  for (const row of rows) {
    assert.equal(row.details?.removed_fields, undefined, `${row.event_type} passed a personal value to the audit helper`);
    assert.equal(row.before_state, null, row.event_type);
    assert.equal(row.after_state, null, row.event_type);
    for (const value of VALUES) assert.ok(!JSON.stringify(row).includes(value), `${row.event_type} holds ${value}`);
  }
  return rows;
}

it('a waiting-list entry is audited by id and field names', async () => {
  const created = await call(waitingList, org, 'POST', {
    body: { client_profile_id: profile.id, student_id: student.id, desired_service_id: service.id, notes: NOTE },
  });
  assert.equal(created.status, 200, explain(created));
  const updated = await call(waitingList, org, 'PUT', { params: { entryId: created.body.id }, body: { notes: NEW_NOTE } });
  assert.equal(updated.status, 200, explain(updated));
  const rows = (await auditOf(['waiting_list_entry'])).filter((row) => row.resource_id === created.body.id);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.details.client_profile_id === profile.id));
  assert.ok(rows.some((row) => JSON.stringify(row.details).includes('"notes"')), 'the changed field is named');
});

it('the intake form is audited by id and field names, from the invitation to the answer', async () => {
  const [form] = await insertRows('forms', [{
    org_id: org.orgId, name: 'קליטה', form_usage: 'waiting_list_intake', form_schema: { sections: [] },
    is_active: true, published_at: new Date().toISOString(), metadata: { published_form_schema: { sections: [] } },
  }]);
  const sent = await call(waitingListIntake, org, 'POST', {
    params: { action: 'send' },
    body: {
      form_id: form.id, desired_service_id: service.id, delivery_method: 'whatsapp', student_first_name: 'פלונית', student_last_name: 'אלמונית',
      identity_number: IDENTITY, phone: PHONE, email: EMAIL, internal_note: NOTE,
    },
  });
  assert.equal(sent.status, 200, explain(sent));
  const submitted = await call(waitingListIntake, org, 'POST', {
    params: { action: 'submit' },
    body: {
      invite_token: sent.body.invite_token,
      intake: {
        student_first_name: 'פלונית', student_last_name: 'אלמונית', contact_name: 'פלונית', contact_last_name: 'אלמונית',
        contact_relationship: 'mother', phone: PHONE, email: EMAIL, identity_number: IDENTITY, notes: NEW_NOTE,
        payment_path_intent: 'private', preferred_days: [1], preferred_times: [{ day: 1, ranges: [{ start: '08:00', end: '12:00' }] }],
      },
    },
  });
  assert.equal(submitted.status, 200, explain(submitted));
  const rows = await auditOf(['client_profile', 'guardian', 'client_guardian', 'form_submission', 'waiting_list_entry']);
  const changed = rows.filter((row) => row.resource_id === sent.body.client_profile_id).flatMap((row) => row.details?.changed_fields || []);
  assert.ok(changed.includes('identity_number') && changed.includes('phone'), JSON.stringify(changed));
  assert.ok(rows.some((row) => row.resource_type === 'guardian' && row.resource_id), 'the guardian is audited');

  // In the next form the family writes a number that belongs to another client, who is not a student yet.
  await admin.from('client_profiles').update({ identity_number: null }).eq('id', sent.body.client_profile_id);
  const again = await call(waitingListIntake, org, 'POST', {
    params: { action: 'send' },
    body: {
      form_id: form.id, desired_service_id: service.id, delivery_method: 'whatsapp', student_first_name: 'פלונית', student_last_name: 'אלמונית',
      identity_number: IDENTITY, phone: PHONE,
    },
  });
  assert.equal(again.status, 200, explain(again));
  const applicant = again.body.client_profile_id;
  await admin.from('client_profiles').update({ identity_number: null }).eq('id', applicant);
  const [owner] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'אחר', last_name: 'בדיקה', identity_number: IDENTITY }]);
  const saved = await call(waitingListIntake, org, 'POST', {
    params: { action: 'submit' },
    body: {
      invite_token: again.body.invite_token,
      intake: {
        student_first_name: 'פלונית', student_last_name: 'אלמונית', contact_name: 'פלונית', contact_last_name: 'אלמונית',
        contact_relationship: 'mother', phone: PHONE, email: EMAIL, identity_number: IDENTITY, payment_path_intent: 'private',
        preferred_days: [1], preferred_times: [{ day: 1, ranges: [{ start: '08:00', end: '12:00' }] }],
      },
    },
  });
  assert.equal(saved.status, 200, explain(saved));
  assert.ok(!JSON.stringify(saved.body).includes('conflict'), 'the family is not told that the number is known');
  const [entry] = await rowsOf('waiting_list_entries', org.orgId, { client_profile_id: applicant });
  assert.equal(entry.metadata.identity_number_conflict_client_profile_id, owner.id);
  const [unchanged] = await rowsOf('client_profiles', org.orgId, { id: applicant });
  assert.equal(unchanged.identity_number, null, 'the number stays with the other client');
});

it('an employee and a document are audited by id and field names', async () => {
  const created = await call(instructors, org, 'POST', {
    body: {
      first_name: 'פלונית', last_name: 'אלמונית', employee_id: 'audit-1', email: EMAIL, phone: PHONE, notes: NOTE,
      service_capabilities: [{ service_id: service.id, max_students: 2, metadata: { comment: NOTE } }],
    },
  });
  assert.equal(created.status, 200, explain(created));
  const updated = await call(instructors, org, 'PUT', { body: { id: created.body.id, notes: NEW_NOTE, service_capabilities: [] } });
  assert.equal(updated.status, 200, explain(updated));
  const [document] = await insertRows('Documents', [{
    org_id: org.orgId, entity_type: 'instructor', entity_id: created.body.id, name: 'פלונית.pdf', original_name: 'פלונית.pdf', path: 'x/b.pdf',
  }]);
  const renamed = await call(documents, org, 'PUT', { params: { id: document.id }, body: { name: 'אלמונית.pdf' } });
  assert.equal(renamed.status, 200, explain(renamed));

  const rows = await auditOf(['instructor', 'employee', 'instructor_file']);
  const updatedFields = (type) => rows.filter((row) => row.resource_type === type).flatMap((row) => row.details.updated_fields || []);
  assert.ok(updatedFields('instructor').includes('notes'), JSON.stringify(rows));
  assert.deepEqual(updatedFields('instructor_file'), ['name']);
  const services = rows.filter((row) => row.event_type === 'instructor.service_capabilities.updated').map((row) => row.details);
  assert.ok(services.some((details) => details.action === 'create' && details.service_ids[0] === service.id));
  assert.ok(services.some((details) => details.action === 'update' && details.previous_service_ids[0] === service.id && !details.service_ids.length));
});

it('a lesson is audited by status, ids and field names, in the org, on each path that changes it', async () => {
  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'פלונית', last_name: 'אלמונית', employee_id: 'audit-2' }]);
  await insertRows('instructor_service_capabilities', [{
    org_id: org.orgId, employee_id: employee.id, service_id: service.id, max_students: 5,
    availability_windows: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((day) => ({ day, start: '06:00', end: '22:00' })),
  }]);
  await insertRows('service_price_history', [{ org_id: org.orgId, service_id: service.id, effective_date: '2000-01-01', amount: 15000 }]);
  await insertRows('RateHistory', [{
    org_id: org.orgId, employee_id: employee.id, service_id: service.id, pay_basis: 'lesson_flat', rate: 100, effective_date: '2000-01-01',
  }]);
  const lessonOn = async (days) => {
    const created = await call(calendar, org, 'POST', {
      body: {
        instructor_employee_id: employee.id, service_id: service.id, student_ids: [student.id],
        datetime_start: `${addDays(todayKey(), days)}T09:00:00Z`,
      },
    });
    assert.equal(created.status, 201, explain(created));
    const [lesson] = await rowsOf('lesson_instances', org.orgId, { id: created.body.id });
    const [participant] = await rowsOf('lesson_participants', org.orgId, { lesson_instance_id: lesson.id });
    return { lesson, participant };
  };

  const marked = await lessonOn(-3);
  const attendance = await call(calendarAttendance, org, 'POST', {
    body: {
      instance_id: marked.lesson.id, participant_id: marked.participant.id, participant_status: 'attended',
      instance_version: marked.lesson.version, participant_version: marked.participant.version,
    },
  });
  assert.equal(attendance.status, 200, explain(attendance));

  const viaCalendar = await lessonOn(5);
  const cancelled = await call(calendar, org, 'PUT', { body: { id: viaCalendar.lesson.id, version: viaCalendar.lesson.version, status: 'cancelled' } });
  assert.equal(cancelled.status, 200, explain(cancelled));

  const rows = await auditOf(['lesson_instance', 'lesson_participant', 'student']);
  const of = (id, eventType) => rows.filter((row) => row.resource_id === id && row.event_type === eventType);
  const [attended] = of(marked.participant.id, 'calendar.lesson_participant.attendance_updated');
  assert.deepEqual([attended.details.previous_status, attended.details.next_status], ['scheduled', 'attended']);
  assert.ok(attended.details.updated_fields.includes('participant_status'));
  const [transition] = of(student.id, 'student.lesson_attendance_changed');
  assert.ok(transition.details.impacts.some((impact) => impact.type === 'participant_status'), 'the impacts keep their type');
  assert.equal(of(viaCalendar.lesson.id, 'calendar.instance.updated')[0].details.status, 'cancelled');
  const [released] = of(viaCalendar.participant.id, 'calendar.lesson_participant.cancelled_by_instance');
  assert.ok(released.details.updated_fields.includes('participant_status'), JSON.stringify(released));
});

it('a shared form block is audited without its text', async () => {
  const created = await call(formBlocks, org, 'POST', { body: { block_type: 'text', name: NOTE, content_schema: { content: NOTE } } });
  assert.equal(created.status, 201, explain(created));
  const updated = await call(formBlocks, org, 'PUT', { params: { blockId: created.body.id }, body: { name: NEW_NOTE } });
  assert.equal(updated.status, 200, explain(updated));
  const rows = await auditOf(['shared_form_block']);
  assert.ok(rows.some((row) => row.details.updated_fields?.includes('name')), JSON.stringify(rows));
});

it('a change to a fund, an authorization, a service, a guardian, a leave, a break or a tag names who made it and the fields', async () => {
  const entries = async (type) => (await rowsOf('audit_log', org.orgId)).filter((row) => row.event_type.startsWith(type));
  const saved = async (handler, method, options, status) => {
    const answer = await call(handler, org, method, options);
    assert.equal(answer.status, status, explain(answer));
    return answer.body;
  };
  const events = (rows) => rows.map((row) => row.event_type).sort();

  const provider = (await saved(medicalProviders, 'POST', { body: { entity: 'provider', name: 'קופה' } }, 201)).created;
  const track = (await saved(medicalProviders, 'POST', { body: {
    entity: 'track', provider_id: provider.id, service_id: service.id, name: 'מסלול', payment_mode: 'partially_paid_by_hmo',
    default_customer_charge_amount: 1000, default_insurer_claim_amount: 5000, default_post_coverage_policy: 'service_default',
  } }, 201)).created;
  const approval = {
    student_id: student.id, provider_id: provider.id, provider_track_id: track.id, authorized_lessons: 10, status: 'active', valid_from: todayKey(), notes: NOTE,
  };
  const { authorization } = await saved(hmoAuthorizations, 'POST', { body: approval }, 201);
  await saved(hmoAuthorizations, 'PUT', { body: { ...approval, id: authorization.id, authorized_lessons: 12, notes: NEW_NOTE } }, 200);
  await saved(hmoAuthorizations, 'PUT', { body: { ...approval, id: authorization.id, authorized_lessons: 12, notes: NEW_NOTE } }, 200);
  await saved(hmoAuthorizations, 'DELETE', { body: { id: authorization.id } }, 200);
  const approvals = await entries('money.hmo_authorization');
  assert.deepEqual(events(approvals), ['money.hmo_authorization_added', 'money.hmo_authorization_cancelled', 'money.hmo_authorization_changed'],
    'saving again without a change adds nothing');
  for (const row of approvals) assert.deepEqual([row.actor_user_id, row.resource_type, row.resource_id], [org.userId, 'student', student.id]);
  assert.deepEqual(approvals.find((row) => row.event_type.endsWith('changed')).details.updated_fields, ['authorized_lessons', 'notes']);
  assert.deepEqual(events(await entries('money.hmo_')).filter((type) => /provider|track/.test(type)), ['money.hmo_provider_added', 'money.hmo_track_added']);

  await saved(services, 'PUT', { body: { id: service.id, name: 'רכיבה טיפולית' } }, 200);
  assert.deepEqual((await entries('service.')).map((row) => [row.event_type, row.details.updated_fields]), [['service.updated', ['name']]]);

  const { guardian } = await saved(guardians, 'POST', { body: { first_name: 'פלונית', phone: PHONE } }, 201);
  await saved(guardians, 'PUT', { params: { id: guardian.id }, body: { first_name: 'פלונית', email: EMAIL } }, 200);
  await saved(guardians, 'DELETE', { params: { id: guardian.id } }, 200);
  assert.deepEqual(events((await entries('guardian.')).filter((row) => row.resource_id === guardian.id)), ['guardian.created', 'guardian.deleted', 'guardian.updated']);
  assert.deepEqual((await entries('guardian.updated'))[0].details.updated_fields, ['email']);

  const [employee] = await insertRows('Employees', [{ org_id: org.orgId, employee_id: 'audit-3', first_name: 'עובד', last_name: 'בדיקה', is_active: true }]);
  const leave = await saved(employeeLeave, 'POST', { body: {
    employee_id: employee.id, leave_type: 'employee_paid', duration_mode: 'full_day', start_date: addDays(todayKey(), 7), end_date: addDays(todayKey(), 7), status: 'approved', notes: NOTE,
  } }, 201);
  await saved(employeeLeave, 'DELETE', { body: { id: leave.id } }, 200);
  assert.deepEqual(events(await entries('leave.')), ['leave.added', 'leave.cancelled']);

  const pause = await saved(instructorBreaks, 'POST', { body: {
    instructor_employee_id: employee.id, datetime_start: `${addDays(todayKey(), 8)}T10:00:00Z`, duration_minutes: 15, break_type: 'break', note: NOTE,
  } }, 201);
  await saved(instructorBreaks, 'DELETE', { query: { id: pause.id } }, 204);
  assert.deepEqual(events(await entries('calendar.break.')), ['calendar.break.created', 'calendar.break.removed']);

  await saved(studentTags, 'POST', { body: { name: 'תגית' } }, 200);
  assert.deepEqual(events(await entries('settings.student_tag')), ['settings.student_tag_create']);
  await auditOf(['student', 'hmo_provider', 'service', 'guardian', 'instructor', 'student_tag']);
});
