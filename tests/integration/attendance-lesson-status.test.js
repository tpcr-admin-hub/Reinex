/**
 * Marking attendance moves the lesson's own status, against a local Supabase stack.
 *
 * The RPC mark_lesson_attendance saves the participant, the lesson's status from all its participants
 * and the attendance snapshot in the lesson's metadata, in one transaction.
 *
 * The handler runs in this process; no Functions host is needed. The test seeds a new org on each
 * run and refuses any Supabase URL that is not on this machine.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/attendance-lesson-status.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import attendanceHandler from '../../api/calendar-attendance/index.js';
import calendarHandler from '../../api/calendar/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { localDateKey } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('attendance-lesson-status seeds data; it runs only against a local Supabase stack.');
  process.exit(1);
}

// Seeds go through the history actor: a tracked table refuses a write with no actor (history_log).
const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });

async function insertRow(table, row) {
  const { data, error } = await admin.from(table).insert(row).select('*').single();
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data;
}

async function seedOrg(role = 'admin') {
  const email = `attendance-status-${RUN_ID}-${role}@test.local`;
  const password = crypto.randomBytes(12).toString('hex');
  const { data: created, error: userError } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (userError) throw new Error(`create user failed: ${userError.message}`);
  cleanup.userIds.push(created.user.id);
  const org = await insertRow('organizations', {
    name: `attendance-status ${RUN_ID} ${role}`, slug: `attendance-status-${RUN_ID}-${role}`, created_by: created.user.id,
  });
  cleanup.orgIds.push(org.id);
  await insertRow('org_memberships', { org_id: org.id, user_id: created.user.id, role });
  const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
  const service = await insertRow('Services', { org_id: org.id, name: `רכיבה ${RUN_ID}`, duration_minutes: 45 });
  const employee = await insertRow('Employees', {
    org_id: org.id, first_name: 'מדריך', last_name: 'בדיקה', employee_id: `attendance-${RUN_ID}`,
  });
  return { orgId: org.id, userId: created.user.id, token: session.session.access_token, serviceId: service.id, employeeId: employee.id };
}

/** A lesson two days ago with the given participants, all scheduled. */
async function seedPastLesson(org, participantCount) {
  const lesson = await insertRow('lesson_instances', {
    org_id: org.orgId,
    service_id: org.serviceId,
    instructor_employee_id: org.employeeId,
    datetime_start: new Date(Date.now() - 2 * 86400000).toISOString(),
    duration_minutes: 45,
    status: 'scheduled',
    created_source: 'one_time',
  });
  const participants = [];
  for (let index = 0; index < participantCount; index += 1) {
    const profile = await insertRow('client_profiles', { org_id: org.orgId, first_name: 'תלמיד', last_name: `${RUN_ID}-${index}` });
    const student = await insertRow('students', { org_id: org.orgId, client_profile_id: profile.id });
    participants.push(await insertRow('lesson_participants', {
      org_id: org.orgId,
      lesson_instance_id: lesson.id,
      student_id: student.id,
      client_profile_id: profile.id,
      participant_status: 'scheduled',
    }));
  }
  return { lesson, participants };
}

async function readLesson(lessonId) {
  const { data, error } = await admin.from('lesson_instances').select('status, version, metadata').eq('id', lessonId).single();
  if (error) throw error;
  return data;
}

/** Calls api/calendar-attendance as the org's user; returns the response. */
async function callAttendance(org, body) {
  const context = {
    env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY },
    log: Object.assign(() => {}, { info: () => {}, warn: () => {}, error: () => {} }),
    res: null,
  };
  await attendanceHandler(context, {
    method: 'POST',
    headers: { authorization: `Bearer ${org.token}`, 'x-org-id': org.orgId },
    query: {},
    body: { org_id: org.orgId, ...body },
  });
  return context.res;
}

/** Marks one participant as the lesson dialog does: with the lesson's and the participant's versions. */
async function mark(org, lessonId, participantId, participantStatus) {
  const lesson = await readLesson(lessonId);
  const { data: participant } = await admin.from('lesson_participants').select('version').eq('id', participantId).single();
  const context = {
    env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY },
    log: Object.assign(() => {}, { info: () => {}, warn: () => {}, error: () => {} }),
    res: null,
  };
  await attendanceHandler(context, {
    method: 'POST',
    headers: { authorization: `Bearer ${org.token}`, 'x-org-id': org.orgId },
    query: {},
    body: {
      org_id: org.orgId,
      instance_id: lessonId,
      participant_id: participantId,
      participant_status: participantStatus,
      instance_version: lesson.version,
      participant_version: participant.version,
    },
  });
  assert.ok(context.res?.status < 300, `mark ${participantStatus}: ${context.res?.status} ${JSON.stringify(context.res?.body)}`);
}

// What this file created; the after hook removes it (cleanup-test-orgs.js).
const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

describe('attendance moves the lesson status (local stack)', () => {
  let org;

  before(async () => {
    org = await seedOrg();
  });

  it('a lesson whose only participant is marked attended is completed, and keeps the snapshot', async () => {
    const { lesson, participants } = await seedPastLesson(org, 1);
    await mark(org, lesson.id, participants[0].id, 'attended');
    const after = await readLesson(lesson.id);
    assert.equal(after.status, 'completed');
    assert.ok(after.metadata?.attendance_resolution_snapshots?.[participants[0].id], 'the attendance snapshot is saved too');
  });

  it('a lesson whose participants are all absent is cancelled, and comes back when one is marked attended', async () => {
    const { lesson, participants } = await seedPastLesson(org, 2);
    await mark(org, lesson.id, participants[0].id, 'no_show');
    await mark(org, lesson.id, participants[1].id, 'no_show');
    assert.equal((await readLesson(lesson.id)).status, 'cancelled');
    await mark(org, lesson.id, participants[1].id, 'attended');
    assert.notEqual((await readLesson(lesson.id)).status, 'cancelled', 'a lesson with an attended participant is not cancelled');
  });

  it('the office marks attendance on a lesson it does not teach (business process S4.1)', async () => {
    const office = await seedOrg('office');
    const { lesson, participants } = await seedPastLesson(office, 1);
    await mark(office, lesson.id, participants[0].id, 'attended');
    assert.equal((await readLesson(lesson.id)).status, 'completed');
  });

  it('a participant of another lesson is not found, for a save and for a preview', async () => {
    const first = await seedPastLesson(org, 1);
    const second = await seedPastLesson(org, 1);
    const save = await callAttendance(org, {
      instance_id: first.lesson.id, participant_id: second.participants[0].id, participant_status: 'attended',
    });
    assert.equal(save.status, 404);
    const preview = await callAttendance(org, {
      action: 'preview-participant-status-change', instance_id: first.lesson.id, participant_id: second.participants[0].id,
      participant_status: 'no_show',
    });
    assert.equal(preview.status, 404);
    const reminder = await callAttendance(org, {
      action: 'update-reminder', instance_id: first.lesson.id, participant_id: second.participants[0].id, reminder_sent: true,
    });
    assert.equal(reminder.status, 404);
  });

  it('a waiver already in place keeps who waived it, when and why when the absence is saved again', async () => {
    const { lesson, participants } = await seedPastLesson(org, 1);
    const id = participants[0].id;
    const first = await callAttendance(org, {
      instance_id: lesson.id, participant_id: id, participant_status: 'no_show', is_excused: true, reason: 'חולה', instructor_compensation_decision: 'not_compensated',
    });
    assert.ok(first.status < 300, JSON.stringify(first.body));
    const read = async () => (await admin.from('lesson_participants')
      .select('charge_waived_at, charge_waiver_reason, charge_waived_by').eq('id', id).single()).data;
    const waived = await read();
    assert.equal(waived.charge_waiver_reason, 'חולה');
    const again = await callAttendance(org, {
      instance_id: lesson.id, participant_id: id, participant_status: 'no_show', is_excused: true, reason: 'אחר', notes: 'עדכון הערה',
    });
    assert.ok(again.status < 300, JSON.stringify(again.body));
    assert.deepEqual(await read(), waived, 'the waiver is the first one, untouched');
  });

  it('the calendar tells the office that a charge was waived, and approving the absence as it is keeps the waiver', async () => {
    const { lesson, participants } = await seedPastLesson(org, 1);
    const id = participants[0].id;
    const saved = await callAttendance(org, {
      instance_id: lesson.id, participant_id: id, participant_status: 'no_show', is_excused: true, instructor_compensation_decision: 'not_compensated',
    });
    assert.ok(saved.status < 300, JSON.stringify(saved.body));
    const day = localDateKey(lesson.datetime_start);
    const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log: Object.assign(() => {}, { info: () => {}, warn: () => {}, error: () => {} }), res: null };
    await calendarHandler(context, {
      method: 'GET', headers: { authorization: `Bearer ${org.token}`, 'x-org-id': org.orgId },
      query: { org_id: org.orgId, start_date: day, end_date: day }, params: {},
    });
    const body = typeof context.res.body === 'string' ? JSON.parse(context.res.body) : context.res.body;
    const row = (Array.isArray(body) ? body : body.instances).find((entry) => entry.id === lesson.id);
    assert.ok(row.participants[0].charge_waived_at);

    await mark(org, lesson.id, id, 'no_show');
    const { data: after } = await admin.from('lesson_participants').select('charge_waived_at').eq('id', id).single();
    assert.ok(after.charge_waived_at);
  });

  it('the preview of the status an absence already has says what it charges', async () => {
    const service = await insertRow('Services', { org_id: org.orgId, name: `מחיר ${RUN_ID}`, duration_minutes: 45 });
    await insertRow('service_price_history', { org_id: org.orgId, service_id: service.id, effective_date: '2020-01-01', amount: 10000 });
    await insertRow('SettingsHistory', { org_id: org.orgId, key: 'billing_consumption_policy', effective_date: '2000-01-01', settings_value: { attended: true, no_show: true } });
    const { lesson, participants } = await seedPastLesson({ ...org, serviceId: service.id }, 1);
    await mark(org, lesson.id, participants[0].id, 'no_show');
    const preview = await callAttendance(org, {
      action: 'preview-participant-status-change', instance_id: lesson.id, participant_id: participants[0].id, target_participant_status: 'no_show',
    });
    const body = typeof preview.body === 'string' ? JSON.parse(preview.body) : preview.body;
    assert.equal(preview.status, 200, JSON.stringify(body));
    assert.equal(body.projected.billing_amount_after, 10000);
  });

  it('the preview of "attended" on an unmarked lesson of a fund says the copay, the pay, the claim and the quota', async () => {
    const { lesson, participants: [participant] } = await seedPastLesson(org, 1);
    const provider = await insertRow('hmo_providers', { org_id: org.orgId, name: `קופה מכסה ${RUN_ID}` });
    const track = await insertRow('hmo_provider_tracks', { org_id: org.orgId, provider_id: provider.id, service_id: org.serviceId, name: 'מסלול' });
    await insertRow('hmo_authorizations', {
      org_id: org.orgId, student_id: participant.student_id, service_id: org.serviceId, provider_id: provider.id, provider_track_id: track.id,
      valid_from: '2000-01-01', authorized_lessons: 10, covered_insurer_claim_amount: 9000, covered_customer_charge_amount: 3000, status: 'active',
    });
    const preview = await callAttendance(org, {
      action: 'preview-participant-status-change', instance_id: lesson.id, participant_id: participant.id, target_participant_status: 'attended',
    });
    const { outcome } = typeof preview.body === 'string' ? JSON.parse(preview.body) : preview.body;
    assert.deepEqual(outcome.charge, { before: 3000, after: 3000, blocked: null, already_counted: true });
    assert.deepEqual(outcome.pay, { before: 0, after: 0, missing_rate: true });
    assert.deepEqual(outcome.fund, { name: provider.name, claim: 9000 });
    assert.deepEqual(outcome.quota, { takes_lesson: true, exhausted: false, used: 1, total: 10 });
  });

  it('a lesson sent to a fund cannot go back to unmarked until the line is no longer active', async () => {
    const { lesson, participants: [participant] } = await seedPastLesson(org, 1);
    await mark(org, lesson.id, participant.id, 'attended');
    const provider = await insertRow('hmo_providers', { org_id: org.orgId, name: `קופה ${RUN_ID}` });
    const track = await insertRow('hmo_provider_tracks', { org_id: org.orgId, provider_id: provider.id, service_id: org.serviceId, name: 'מסלול' });
    const authorization = await insertRow('hmo_authorizations', {
      org_id: org.orgId, student_id: participant.student_id, service_id: org.serviceId, provider_id: provider.id, provider_track_id: track.id,
      valid_from: '2000-01-01', authorized_lessons: 10, covered_insurer_claim_amount: 9000, covered_customer_charge_amount: 3000, status: 'active',
    });
    const line = await insertRow('insurance_submissions', { org_id: org.orgId, lesson_participant_id: participant.id, hmo_authorization_id: authorization.id });
    const restore = () => callAttendance(org, { instance_id: lesson.id, participant_id: participant.id, participant_status: 'scheduled' });

    const refused = await restore();
    assert.equal(refused.status, 409);
    const body = typeof refused.body === 'string' ? JSON.parse(refused.body) : refused.body;
    assert.equal(body.code, 'lesson_submitted_to_fund');
    assert.equal(body.message_kind, 'user');
    assert.equal((await readLesson(lesson.id)).status, 'completed', 'nothing was saved');

    await admin.from('insurance_submissions').update({ voided_at: new Date().toISOString() }).eq('id', line.id);
    assert.equal((await restore()).status, 200);
    assert.equal((await readLesson(lesson.id)).status, 'scheduled');
  });

  it('a lesson is undocumented until everyone who came has a saved report, where a report is expected', async () => {
    const { lesson, participants } = await seedPastLesson(org, 3);
    await mark(org, lesson.id, participants[0].id, 'attended');
    await mark(org, lesson.id, participants[1].id, 'attended');
    await mark(org, lesson.id, participants[2].id, 'no_show');
    const state = async () => {
      const day = localDateKey(lesson.datetime_start);
      const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log: Object.assign(() => {}, { info: () => {}, warn: () => {}, error: () => {} }), res: null };
      await calendarHandler(context, {
        method: 'GET', headers: { authorization: `Bearer ${org.token}`, 'x-org-id': org.orgId },
        query: { org_id: org.orgId, start_date: day, end_date: day }, params: {},
      });
      assert.equal(context.res.status, 200, JSON.stringify(context.res.body));
      const body = typeof context.res.body === 'string' ? JSON.parse(context.res.body) : context.res.body;
      return (Array.isArray(body) ? body : body.instances).find((row) => row.id === lesson.id).documentation_status;
    };
    const report = (participant) => insertRow('form_submissions', {
      org_id: org.orgId, form_id: form.id, client_profile_id: participant.client_profile_id, student_id: participant.student_id,
      lesson_participant_id: participant.id, source: 'internal', answers: {}, otp_metadata: {},
    });
    const form = await insertRow('forms', { org_id: org.orgId, name: 'דיווח', form_usage: 'session_report', form_schema: {} });

    await admin.from('organizations').update({ permissions: { session_reports_enabled: true } }).eq('id', org.orgId);
    assert.equal(await state(), null, 'the service has no report form');
    await admin.from('Services').update({ report_form_id: form.id }).eq('id', org.serviceId);
    assert.equal(await state(), 'undocumented');
    await report(participants[0]);
    assert.equal(await state(), 'undocumented');
    await report(participants[1]);
    assert.equal(await state(), 'documented');
    await admin.from('organizations').update({ permissions: { session_reports_enabled: false } }).eq('id', org.orgId);
    assert.equal(await state(), null, 'the feature is off');
    await admin.from('Services').update({ report_form_id: null }).eq('id', org.serviceId);
  });

  it('who came is marked only once the lesson started; a cancellation can be marked ahead', async () => {
    const { lesson, participants } = await seedPastLesson(org, 1);
    await admin.from('lesson_instances').update({ datetime_start: new Date(Date.now() + 10 * 60000).toISOString() }).eq('id', lesson.id);
    const ids = { instance_id: lesson.id, participant_id: participants[0].id };
    const send = async (body) => {
      const result = await callAttendance(org, { ...ids, ...body });
      return [result.status, (typeof result.body === 'string' ? JSON.parse(result.body) : result.body).code];
    };
    for (const body of [
      { participant_status: 'attended' }, { participant_status: 'no_show' }, { attended: true },
      { action: 'preview-participant-status-change', target_participant_status: 'no_show' },
    ]) assert.deepEqual(await send(body), [409, 'mark_before_lesson_start'], JSON.stringify(body));
    assert.equal((await readLesson(lesson.id)).status, 'scheduled');
    assert.equal((await send({ participant_status: 'cancelled_student' }))[0], 200);
    await admin.from('lesson_instances').update({ datetime_start: new Date(Date.now() - 60000).toISOString() }).eq('id', lesson.id);
    assert.equal((await send({ participant_status: 'attended' }))[0], 200, 'from the minute it starts');
  });

  it('an instructor marks who came in their own lessons, and nothing the office decides', async () => {
    const teacher = await seedOrg('member');
    await admin.from('Employees').update({ user_id: teacher.userId }).eq('id', teacher.employeeId);
    const own = await seedPastLesson(teacher, 1);
    const ids = { instance_id: own.lesson.id, participant_id: own.participants[0].id };
    const mark = async (participant_status, more = {}) => {
      const result = await callAttendance(teacher, { ...ids, participant_status, ...more });
      return { status: result.status, body: typeof result.body === 'string' ? JSON.parse(result.body) : result.body };
    };

    for (const status of ['attended', 'scheduled', 'no_show', 'attended']) {
      const saved = await mark(status);
      assert.equal(saved.status, 200, `${status}: ${JSON.stringify(saved.body)}`);
      assert.equal(saved.body.billing_warnings, undefined);
    }
    assert.equal((await mark('cancelled_student')).body.code, 'cancellation_is_for_the_office');
    assert.equal((await mark('no_show', { instructor_compensation_decision: 'compensated' })).body.code, 'finance_decision_is_for_the_office');
    for (const action of ['update-reminder', 'status-requirements', 'preview-restore-to-scheduled', 'preview-participant-status-change']) {
      const refused = await callAttendance(teacher, { ...ids, action, participant_status: 'no_show', target_participant_status: 'no_show', reminder_sent: true });
      assert.equal(refused.status, 403, action);
    }

    await admin.from('lesson_participants').update({ participant_status: 'cancelled_student' }).eq('id', ids.participant_id);
    assert.equal((await mark('attended')).body.code, 'cancellation_is_for_the_office');
    await admin.from('lesson_participants').update({ participant_status: 'attended' }).eq('id', ids.participant_id);

    const other = await insertRow('Employees', { org_id: teacher.orgId, first_name: 'אחר', last_name: 'מדריך', employee_id: `other-${RUN_ID}` });
    await admin.from('lesson_instances').update({ instructor_employee_id: other.id }).eq('id', own.lesson.id);
    assert.equal((await mark('no_show')).status, 403);
  });
});
