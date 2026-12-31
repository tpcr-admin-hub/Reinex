/* eslint-env node */
/**
 * Creating a lesson and marking its attendance, against a local Supabase stack: a repeated request
 * makes one lesson, overlaps and suspensions are refused, the price typed for a one-time customer is
 * the price charged, every id in the request is of the org, and the range read is complete.
 *
 * The handlers run in this process (calendar-fixture.js); no Functions host is needed.
 * Run: node --test tests/integration/lesson-create.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import calendarHandler from '../../api/calendar/index.js';
import conflictsHandler from '../../api/calendar-conflicts/index.js';
import breaksHandler from '../../api/instructor-breaks/index.js';
import lessonInstancesHandler from '../../api/lesson-instances/index.js';
import attendanceHandler from '../../api/calendar-attendance/index.js';
import { computeLiveCharges, loadBillingFacts, projectParticipantCharge } from '../../api/_shared/billing-facts.js';
import { resolveCountedLesson } from '../../api/_shared/pay-calculation.js';
import { loadFinancePolicies } from '../../api/_shared/employee-finance.js';
import { loadRateHistoryRows } from '../../api/_shared/rate-history.js';
import { addDays, localDateKey, todayKey } from '../../api/_shared/local-time.js';
import { admin, assertStatus, call, cleanup, insertRows, readRows, seedMember, seedOrg, seedStudents } from './calendar-fixture.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

after(() => cleanupTestOrgs(cleanup));

// Each test takes its own day, so its lessons do not overlap another test's.
let nextDay = 30;
/** 09:00 to 12:00 local on a day of its own, with minutes added. */
function slot(minutes = 0, day = (nextDay += 1)) {
  return new Date(Date.parse(`${addDays(todayKey(), day)}T08:00:00Z`) + minutes * 60000).toISOString();
}

const lessonBody = (org, extra) => ({ instructor_employee_id: org.employeeId, service_id: org.serviceId, ...extra });
const create = (org, extra, options) => call(calendarHandler, org, { body: lessonBody(org, extra), ...options });
const lessonsOf = (org) => readRows('lesson_instances', org.orgId);

async function chargeOf(org, lessonId) {
  const [participant] = (await readRows('lesson_participants', org.orgId)).filter((row) => row.lesson_instance_id === lessonId);
  const facts = await loadBillingFacts(admin, org.orgId, { clientProfileId: participant.client_profile_id });
  return projectParticipantCharge(facts, participant.id, { participantStatus: 'attended', chargeWaivedAt: null, instanceStatus: 'completed' }, { now: new Date() }).after;
}

describe('creating a lesson (local stack)', () => {
  let org;
  before(async () => { org = await seedOrg('create', { instructors: 2 }); });

  it('the same key returns the same lesson, also for requests that arrive together', async () => {
    const [student] = await seedStudents(org, 1);
    const body = { datetime_start: slot(), student_ids: [student.studentId], idempotency_key: crypto.randomUUID() };
    const results = await Promise.all([1, 2, 3].map(() => create(org, body)));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 200, 201], JSON.stringify(results.map((r) => r.body)));
    assert.equal(new Set(results.map((result) => result.body.id)).size, 1);
    const participants = (await readRows('lesson_participants', org.orgId)).filter((row) => row.lesson_instance_id === results[0].body.id);
    assert.equal(participants.length, 1);
    assert.equal(participants[0].client_profile_id, student.clientProfileId);
  });

  it('a lesson on a break is warned about, and so is a break on a lesson; both are saved', async () => {
    const [student] = await seedStudents(org, 1);
    const day = (nextDay += 1);
    const check = (start) => call(conflictsHandler, org, { body: {
      datetime_start: start, duration_minutes: 45, instructor_employee_id: org.employeeId, service_id: org.serviceId, student_ids: [student.studentId],
    } });
    const addBreak = (start, extra) => call(breaksHandler, org, { body: {
      instructor_employee_id: org.employeeId, datetime_start: start, duration_minutes: 30, break_type: 'meeting', ...extra,
    } });

    const pause = await addBreak(slot(0, day), { note: 'צוות' });
    assertStatus(pause, 201);
    assert.deepEqual(pause.body.overlapping_lesson_hours, []);
    const under = await check(slot(15, day));
    assert.deepEqual(under.body.conflicts.map((row) => row.type), ['break_overlap']);
    assert.match(under.body.conflicts[0].message, /פגישה \(צוות\)/);
    assert.deepEqual((await check(slot(30, day))).body.conflicts, [], 'right after the break');
    assertStatus(await create(org, { datetime_start: slot(15, day), duration_minutes: 45, student_ids: [student.studentId] }), 201);

    const second = await addBreak(slot(45, day));
    assertStatus(second, 201);
    assert.equal(second.body.overlapping_lesson_hours.length, 1);
    const moved = await call(breaksHandler, org, { method: 'PUT', body: { id: second.body.id, datetime_start: slot(60, day) } });
    assertStatus(moved, 200);
    assert.deepEqual(moved.body.overlapping_lesson_hours, [], 'the lesson ends when the break starts');
    const other = await call(breaksHandler, org, { body: { instructor_employee_id: org.employeeIds[1], datetime_start: slot(15, day), duration_minutes: 30 } });
    assert.deepEqual(other.body.overlapping_lesson_hours, [], 'another instructor');
  });

  it('an overlap of the instructor or of a client is refused until the shown lesson is acknowledged', async () => {
    const [first, second] = await seedStudents(org, 2, 'חופף');
    const start = slot();
    const existing = await create(org, { datetime_start: start, student_ids: [first.studentId] });
    assertStatus(existing, 201);
    const later = new Date(Date.parse(start) + 30 * 60000).toISOString();

    const sameInstructor = await create(org, { datetime_start: later, student_ids: [second.studentId] });
    assertStatus(sameInstructor, 409);
    assert.equal(sameInstructor.body.code, 'lesson_overlap');
    assert.equal(sameInstructor.body.message_kind, 'user');
    assert.deepEqual(sameInstructor.body.conflicts.map((row) => [row.type, row.instance_id]), [['instructor_overlap', existing.body.id]]);

    const sameClient = await create(org, { datetime_start: later, instructor_employee_id: org.employeeIds[1], student_ids: [first.studentId] });
    assertStatus(sameClient, 409);
    assert.deepEqual(sameClient.body.conflicts.map((row) => row.type), ['client_profile_overlap']);
    assert.match(sameClient.body.conflicts[0].message, /חופף 1/);

    // The check before saving names the same lessons.
    const check = await call(conflictsHandler, org, {
      body: { instructor_employee_id: org.employeeIds[1], service_id: org.serviceId, datetime_start: later, duration_minutes: 45, student_ids: [first.studentId] },
    });
    assert.deepEqual(check.body.conflicts.map((row) => row.instance_id), [existing.body.id]);
    assert.equal(check.body.conflicts[0].message, sameClient.body.conflicts[0].message);

    const other = crypto.randomUUID();
    assertStatus(await create(org, { datetime_start: later, student_ids: [second.studentId], acknowledged_conflict_instance_ids: [other] }), 409);
    assertStatus(await create(org, { datetime_start: later, student_ids: [second.studentId], acknowledged_conflict_instance_ids: [existing.body.id] }), 201);
    // A lesson that starts when another ends does not overlap it.
    const back = new Date(Date.parse(later) + 45 * 60000).toISOString();
    assertStatus(await create(org, { datetime_start: back, student_ids: [second.studentId] }), 201);
  });

  it('someone who cancelled is free at that time', async () => {
    const [student] = await seedStudents(org, 1, 'ביטול');
    const start = slot();
    const first = await create(org, { datetime_start: start, student_ids: [student.studentId] });
    assertStatus(first, 201);
    await admin.from('lesson_participants').update({ participant_status: 'cancelled_student' }).eq('lesson_instance_id', first.body.id);
    const query = { instructor_employee_id: org.employeeIds[1], service_id: org.serviceId, datetime_start: start, duration_minutes: 45, student_ids: [student.studentId] };
    assert.deepEqual((await call(conflictsHandler, org, { body: query })).body.conflicts, []);
    assertStatus(await create(org, { datetime_start: start, instructor_employee_id: org.employeeIds[1], student_ids: [student.studentId] }), 201);
  });

  it('two different requests for the same time make one lesson', async () => {
    const [first, second] = await seedStudents(org, 2, 'יחד');
    const start = slot();
    const results = await Promise.all([first, second].map((student) => create(org, { datetime_start: start, student_ids: [student.studentId] })));
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  });

  it('a client suspended on the lesson date is refused, and not before the suspension', async () => {
    const [student] = await seedStudents(org, 1, 'מושהה');
    const day = (nextDay += 2);
    await insertRows('client_settings_history', [{
      org_id: org.orgId, client_profile_id: student.clientProfileId, setting_key: 'status',
      effective_date: addDays(todayKey(), day), settings_value: 'inactive',
    }]);
    const refused = await create(org, { datetime_start: slot(0, day), student_ids: [student.studentId] });
    assertStatus(refused, 409);
    assert.equal(refused.body.code, 'client_suspended_on_date');
    assert.match(refused.body.message, /השהיה.*מושהה 1/);
    assertStatus(await create(org, { datetime_start: slot(0, day - 1), student_ids: [student.studentId] }), 201);

    const [free] = await seedStudents(org, 1, 'פנוי');
    const lesson = await create(org, { datetime_start: slot(120, day), student_ids: [free.studentId] });
    const added = await call(lessonInstancesHandler, org, { method: 'PATCH', body: { action: 'add-participant', instance_id: lesson.body.id, student_id: student.studentId } });
    assertStatus(added, 409);
    assert.equal(added.body.code, 'client_suspended_on_date');
  });

  it('one place is left: of two people who add a client together one is refused, and a place that was cancelled is free', async () => {
    const students = await seedStudents(org, 4, 'מקום');
    const { data: capability } = await admin.from('instructor_service_capabilities').select('id, max_students').eq('org_id', org.orgId).limit(1).single();
    await admin.from('instructor_service_capabilities').update({ max_students: 2 }).eq('org_id', org.orgId);
    const lesson = await create(org, { datetime_start: slot(), student_ids: [students[0].studentId] });
    assertStatus(lesson, 201);
    const add = (student, extra = {}) => call(lessonInstancesHandler, org, { method: 'PATCH', body: { action: 'add-participant', instance_id: lesson.body.id, student_id: student.studentId, ...extra } });
    const results = await Promise.all([students[1], students[2], students[3]].map((student) => add(student)));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 422, 422]);
    assert.equal(results.find((result) => result.status === 422).body.message, 'capacity_exceeded');
    assert.equal((await add(students[0])).body.message, 'participant_already_exists');
    await admin.from('lesson_participants').update({ participant_status: 'cancelled_student' }).eq('lesson_instance_id', lesson.body.id).eq('student_id', students[0].studentId);
    const late = [students[1], students[2], students[3]][results.findIndex((result) => result.status === 422)];
    assertStatus(await add(late), 200);
    await admin.from('instructor_service_capabilities').update({ max_students: capability.max_students }).eq('org_id', org.orgId);
  });

  it('a client who has another lesson at that time is added only past the overlap the office saw', async () => {
    const [busy, other] = await seedStudents(org, 2, 'כפול');
    const start = slot();
    const first = await create(org, { datetime_start: start, student_ids: [busy.studentId] });
    assertStatus(first, 201);
    const second = await create(org, { datetime_start: start, student_ids: [other.studentId], acknowledged_conflict_instance_ids: [first.body.id] });
    assertStatus(second, 201);
    const add = (acknowledged) => call(lessonInstancesHandler, org, { method: 'PATCH', body: { action: 'add-participant', instance_id: second.body.id, student_id: busy.studentId, acknowledged_conflict_instance_ids: acknowledged } });
    const refused = await add([]);
    assertStatus(refused, 409);
    assert.equal(refused.body.code, 'lesson_overlap');
    assert.deepEqual(refused.body.conflicts.map((conflict) => conflict.instance_id), [first.body.id]);
    assertStatus(await add([first.body.id]), 200);
  });

  it('every id in the request is of the org', async () => {
    const other = await seedOrg('foreign');
    const [mine] = await seedStudents(org, 1, 'שלי');
    const [foreign] = await seedStudents(other, 1, 'זר');
    const [foreignTemplate] = await insertRows('lesson_templates', [{
      org_id: other.orgId, instructor_employee_id: other.employeeId, service_id: other.serviceId, day_of_week: 'monday',
      time_of_day: '09:00', duration_minutes: 45, valid_from: '2026-01-01', is_active: true,
    }]);
    const start = slot();
    const before = (await lessonsOf(org)).length;
    const base = { datetime_start: start, student_ids: [mine.studentId] };
    const cases = [
      [{ ...base, template_id: foreignTemplate.id }, 'invalid_template_id'],
      [{ ...base, service_id: other.serviceId }, 'invalid_service_id'],
      [{ ...base, instructor_employee_id: other.employeeId }, 'invalid_instructor_employee_id'],
      [{ ...base, student_ids: [mine.studentId, foreign.studentId] }, 'invalid_student_id'],
      [{ ...base, client_profile_ids: [foreign.clientProfileId] }, 'invalid_client_profile_id'],
    ];
    for (const [body, message] of cases) {
      const viaCalendar = await create(org, body);
      assertStatus(viaCalendar, 400);
      assert.equal(viaCalendar.body.message, message);
      if (message === 'invalid_template_id') continue; // lesson-instances takes no template
      const viaInstances = await call(lessonInstancesHandler, org, { body: { ...lessonBody(org, body), duration_minutes: 45 } });
      assert.ok([400, 422].includes(viaInstances.status), JSON.stringify(viaInstances.body));
      assert.equal(viaInstances.body.message, message);
    }
    assert.equal((await lessonsOf(org)).length, before);

    const lesson = await create(org, base);
    assertStatus(lesson, 201);
    const [another] = await seedStudents(org, 1, 'נוסף');
    for (const [ids, message] of [
      [{ student_id: foreign.studentId }, 'invalid_student_id'],
      [{ student_id: another.studentId, client_profile_id: foreign.clientProfileId }, 'invalid_client_profile_id'],
      [{ student_id: another.studentId, client_profile_id: mine.clientProfileId }, 'student_client_profile_mismatch'],
    ]) {
      const added = await call(lessonInstancesHandler, org, { method: 'PATCH', body: { action: 'add-participant', instance_id: lesson.body.id, ...ids } });
      assertStatus(added, 400);
      assert.equal(added.body.message, message);
    }
    const [row] = (await lessonsOf(org)).filter((item) => item.id === lesson.body.id);
    for (const change of [{ service_id: other.serviceId }, { instructor_employee_id: other.employeeId }]) {
      const moved = await call(calendarHandler, org, { method: 'PUT', body: { id: row.id, version: row.version, ...change } });
      assert.ok(moved.status >= 400 && moved.status < 500, `${moved.status} ${JSON.stringify(moved.body)}`);
    }
    const [unchanged] = (await lessonsOf(org)).filter((item) => item.id === lesson.body.id);
    assert.deepEqual([unchanged.service_id, unchanged.instructor_employee_id], [org.serviceId, org.employeeId]);
  });

  it('POST /api/lesson-instances writes by the same rules', async () => {
    const [student] = await seedStudents(org, 1, 'מופע');
    const body = { ...lessonBody(org, { datetime_start: slot(), student_ids: [student.studentId] }), duration_minutes: 45, idempotency_key: crypto.randomUUID() };
    const first = await call(lessonInstancesHandler, org, { body });
    assertStatus(first, 201);
    assert.equal(first.body.participants.length, 1);
    assert.equal(first.body.participants[0].client_profile_id, student.clientProfileId);
    const again = await call(lessonInstancesHandler, org, { body });
    assertStatus(again, 200);
    assert.equal(again.body.id, first.body.id);
    assertStatus(await call(lessonInstancesHandler, org, { body: { ...body, idempotency_key: crypto.randomUUID() } }), 409);
  });
});

describe('the price of a one-time customer (local stack)', () => {
  let org;
  let unpricedServiceId;
  before(async () => {
    org = await seedOrg('price');
    const [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'ללא מחיר', duration_minutes: 45 }]);
    unpricedServiceId = service.id;
    const [capability] = await readRows('instructor_service_capabilities', org.orgId);
    await insertRows('instructor_service_capabilities', [{
      org_id: org.orgId, employee_id: org.employeeId, service_id: unpricedServiceId, max_students: 10, availability_windows: capability.availability_windows,
    }]);
    await insertRows('RateHistory', [{
      org_id: org.orgId, employee_id: org.employeeId, service_id: unpricedServiceId, pay_basis: 'lesson_flat', rate: 100, effective_date: '2000-01-01',
    }]);
  });
  /** What each lesson of the customer is charged once all have ended, by lesson id. */
  const amountsOf = async (clientProfileId) => {
    const facts = await loadBillingFacts(admin, org.orgId, { clientProfileId });
    const { charges } = computeLiveCharges(facts, { now: new Date(Date.now() + 400 * 24 * 3600 * 1000) });
    return Object.fromEntries(charges.map((charge) => [charge.lesson_instance_id, charge.amount]));
  };
  const customer = async (name) => (await insertRows('client_profiles', [{ org_id: org.orgId, first_name: name, last_name: 'מזדמן' }]))[0].id;

  it('a price is asked for when nothing sets one, and the price typed is the one charged', async () => {
    const id = await customer('דנה');
    const body = { datetime_start: slot(), service_id: unpricedServiceId, client_profile_ids: [id] };
    const missing = await create(org, body);
    assertStatus(missing, 400);
    assert.equal(missing.body.code, 'missing_direct_client_charge_amount');
    assert.equal(missing.body.message_kind, 'user');
    for (const invalid of [-1, 10.5, 'abc', 1_000_001]) {
      assertStatus(await create(org, { ...body, direct_client_charge_amount: invalid }), 400);
    }
    const saved = await create(org, { ...body, direct_client_charge_amount: 18000 });
    assertStatus(saved, 201);
    const charge = await chargeOf(org, saved.body.id);
    assert.equal(charge.amount, 18000);
    assert.equal(charge.counted, true);
  });

  it('a typed price stays with its lesson: other days, other services and the same day keep theirs', async () => {
    const id = await customer('יעל');
    const day = (nextDay += 10);
    const later = await create(org, { datetime_start: slot(0, day + 5), client_profile_ids: [id] });
    assertStatus(later, 201);
    const priced = await create(org, { datetime_start: slot(0, day), client_profile_ids: [id], direct_client_charge_amount: 9000 });
    assertStatus(priced, 201);
    assert.equal((await chargeOf(org, priced.body.id)).amount, 9000);
    const { data: [participant] } = await admin.from('lesson_participants').select('id').eq('lesson_instance_id', later.body.id);
    const facts = await loadBillingFacts(admin, org.orgId, { clientProfileId: id });
    const laterCharge = projectParticipantCharge(facts, participant.id, { participantStatus: 'attended', chargeWaivedAt: null, instanceStatus: 'completed' }, { now: new Date() }).after;
    assert.equal(laterCharge.amount, 15000, 'a lesson already in the calendar keeps its price');

    const sameDay = await create(org, { datetime_start: slot(120, day), client_profile_ids: [id] });
    const next = await create(org, { datetime_start: slot(0, day + 7), client_profile_ids: [id] });
    assert.deepEqual((await amountsOf(id)), {
      [priced.body.id]: 9000, [sameDay.body.id]: 15000, [later.body.id]: 15000, [next.body.id]: 15000,
    });
    assertStatus(await create(org, { datetime_start: slot(0, day + 8), service_id: unpricedServiceId, client_profile_ids: [id] }), 400);
    assert.deepEqual((await readRows('client_settings_history', org.orgId)).filter((row) => row.client_profile_id === id && row.setting_key === 'price'), []);
  });

  it('a moved lesson keeps its typed price, and the preview of another service shows what is charged', async () => {
    const id = await customer('נועה');
    const day = (nextDay += 10);
    const typed = await create(org, { datetime_start: slot(0, day), service_id: unpricedServiceId, client_profile_ids: [id], direct_client_charge_amount: 50000 });
    assertStatus(typed, 201);
    const change = (body) => call(calendarHandler, org, { method: 'PUT', body });
    const chargeLines = (result) => result.body.preview.impacts.filter((impact) => ['charge_change', 'agreed_price_kept'].includes(impact.type));

    const move = { id: typed.body.id, datetime_start: slot(120, day - 3), instructor_employee_id: org.employeeId };
    const movePreview = await change({ ...move, action: 'preview-update-instance' });
    assertStatus(movePreview, 200);
    assert.deepEqual(chargeLines(movePreview), []);
    assertStatus(await change(move), 200);
    assert.equal((await amountsOf(id))[typed.body.id], 50000);

    const kept = await change({ id: typed.body.id, service_id: org.serviceId, action: 'preview-update-instance' });
    assertStatus(kept, 200);
    assert.deepEqual(chargeLines(kept).map((impact) => [impact.type, impact.message]), [['agreed_price_kept', 'המחיר שנקבע לשיעור של נועה מזדמן נשאר ₪500.00.']]);
    assertStatus(await change({ id: typed.body.id, service_id: org.serviceId }), 200);
    assert.equal((await amountsOf(id))[typed.body.id], 50000);

    const plain = await create(org, { datetime_start: slot(0, day), client_profile_ids: [id] });
    const changed = await change({ id: plain.body.id, service_id: unpricedServiceId, action: 'preview-update-instance' });
    assert.deepEqual(chargeLines(changed).map((impact) => [impact.type, impact.severity, impact.message]), [
      ['charge_change', 'warning', 'החיוב של נועה מזדמן: ₪150.00 לפני השינוי, ללא מחיר אחריו.'],
    ]);
  });

  it('a refused lesson leaves no price behind, and an instructor does not create a lesson', async () => {
    const id = await customer('רון');
    const start = slot();
    const [student] = await seedStudents(org, 1);
    assertStatus(await create(org, { datetime_start: start, student_ids: [student.studentId] }), 201);
    assertStatus(await create(org, { datetime_start: start, client_profile_ids: [id], direct_client_charge_amount: 7000 }), 409);
    assert.equal((await readRows('lesson_participants', org.orgId)).filter((row) => row.client_profile_id === id).length, 0);

    const teacher = await seedMember(org.orgId, 'teacher', 'member');
    await admin.from('Employees').update({ user_id: teacher.userId }).eq('id', org.employeeId);
    assertStatus(await create(org, { datetime_start: slot(), client_profile_ids: [id] }, { as: teacher }), 403);
  });
});

describe('reading a range (local stack)', () => {
  it('returns every lesson of a range longer than one page, with the guardians', { timeout: 120000 }, async () => {
    const org = await seedOrg('range');
    const students = await seedStudents(org, 130);
    const guardians = await insertRows('guardians', students.map((_, index) => ({
      org_id: org.orgId, first_name: 'הורה', last_name: `${index}`, phone: `05${String(10000000 + index)}`,
    })));
    await insertRows('client_guardians', students.map((student, index) => ({
      org_id: org.orgId, client_profile_id: student.clientProfileId, guardian_id: guardians[index].id, is_primary: true, relationship: 'mother',
    })));
    const lessons = await insertRows('lesson_instances', Array.from({ length: 1050 }, (_, index) => ({
      org_id: org.orgId, service_id: org.serviceId, instructor_employee_id: org.employeeId,
      // Several lessons share a start, so the pages need a second sort key.
      datetime_start: slot(60 * Math.floor(index / 50), 400), duration_minutes: 45, status: 'scheduled', created_source: 'one_time',
    })));
    await insertRows('lesson_participants', lessons.map((lesson, index) => ({
      org_id: org.orgId, lesson_instance_id: lesson.id, participant_status: 'scheduled',
      student_id: students[index % students.length].studentId, client_profile_id: students[index % students.length].clientProfileId,
    })));
    const read = await call(calendarHandler, org, {
      method: 'GET', query: { start_date: addDays(todayKey(), 398), end_date: addDays(todayKey(), 403) },
    });
    assertStatus(read, 200);
    assert.equal(read.body.length, 1050);
    assert.equal(new Set(read.body.map((lesson) => lesson.id)).size, 1050);
    assert.ok(read.body.every((lesson) => lesson.participants[0].student.primary_guardian?.phone), 'every participant has the guardian phone');
  });
});

describe('marking attendance (local stack)', () => {
  let org;
  before(async () => { org = await seedOrg('mark'); });

  async function pastLesson(count, daysAgo) {
    const students = await seedStudents(org, count, 'נוכחות');
    const [lesson] = await insertRows('lesson_instances', [{
      org_id: org.orgId, service_id: org.serviceId, instructor_employee_id: org.employeeId, datetime_start: slot(0, -daysAgo),
      duration_minutes: 45, status: 'scheduled', created_source: 'one_time',
    }]);
    const participants = await insertRows('lesson_participants', students.map((student) => ({
      org_id: org.orgId, lesson_instance_id: lesson.id, participant_status: 'scheduled',
      student_id: student.studentId, client_profile_id: student.clientProfileId,
    })));
    return { lesson, participants };
  }
  const mark = (lesson, participant, extra) => call(attendanceHandler, org, {
    body: { instance_id: lesson.id, participant_id: participant.id, instance_version: lesson.version, participant_version: participant.version, ...extra },
  });
  const readLesson = async (id) => (await admin.from('lesson_instances').select('*, lesson_participants(*)').eq('id', id).single()).data;
  async function payOf(id) {
    const { lesson_participants: participants, ...instance } = await readLesson(id);
    const policies = await loadFinancePolicies(admin, org.orgId, { asOf: localDateKey(instance.datetime_start) });
    return resolveCountedLesson({
      instance, participants, policies, servicePaymentModel: 'fixed_rate', now: new Date(),
      waivedParticipantIds: new Set(participants.filter((row) => row.charge_waived_at).map((row) => row.id)),
      rateRows: await loadRateHistoryRows(admin, org.orgId, { employeeIds: [org.employeeId] }),
    });
  }

  it('people marking different participants of one lesson at once are all kept', async () => {
    const { lesson, participants } = await pastLesson(6, 3);
    const results = await Promise.all(participants.map((participant, index) => (
      mark(lesson, participant, { participant_status: index === 0 ? 'attended' : 'no_show', notes: `הערה ${index}` })
    )));
    for (const result of results) assertStatus(result, 200);
    const saved = await readLesson(lesson.id);
    assert.equal(saved.status, 'completed');
    assert.deepEqual(Object.keys(saved.metadata.attendance_resolution_snapshots).sort(), participants.map((row) => row.id).sort());
    const byId = new Map(saved.lesson_participants.map((row) => [row.id, row]));
    participants.forEach((participant, index) => {
      assert.equal(byId.get(participant.id).participant_status, index === 0 ? 'attended' : 'no_show');
      assert.equal(byId.get(participant.id).metadata.notes, `הערה ${index}`);
    });
  });

  it('a participant changed meanwhile is a version conflict and nothing is written', async () => {
    const { lesson, participants: [participant] } = await pastLesson(1, 4);
    assertStatus(await mark(lesson, participant, { participant_status: 'attended' }), 200);
    const stale = await mark(lesson, participant, { participant_status: 'no_show' });
    assertStatus(stale, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal((await readLesson(lesson.id)).lesson_participants[0].participant_status, 'attended');
  });

  it('a waiver needs the answer whether the instructor was there, and the answer decides the pay', async () => {
    const cases = [['compensated', true], ['not_compensated', false]];
    for (const [index, [decision, paid]] of cases.entries()) {
      const { lesson, participants: [participant] } = await pastLesson(1, 5 + index);
      const refused = await mark(lesson, participant, { participant_status: 'no_show', is_excused: true });
      assertStatus(refused, 422);
      assert.equal(refused.body.code, 'waiver_decision_required');
      assert.equal(refused.body.message_kind, 'user');
      assert.equal((await readLesson(lesson.id)).lesson_participants[0].participant_status, 'scheduled');

      const preview = await mark(lesson, participant, {
        action: 'preview-participant-status-change', target_participant_status: 'no_show', is_excused: true, instructor_compensation_decision: decision,
      });
      assertStatus(preview, 200);
      assertStatus(await mark(lesson, participant, { participant_status: 'no_show', is_excused: true, instructor_compensation_decision: decision }), 200);
      const pay = await payOf(lesson.id);
      assert.equal(pay.counted, paid);
      assert.equal(preview.body.projected.instructor_earning_after, pay.payout_amount || 0, 'the preview says what the save pays');

      // Saving the note again keeps the waiver and the answer.
      const [current] = (await readLesson(lesson.id)).lesson_participants;
      assertStatus(await mark(lesson, current, { participant_status: 'no_show', is_excused: true, notes: 'עודכן' }), 200);
      const [resaved] = (await readLesson(lesson.id)).lesson_participants;
      assert.equal(resaved.metadata.workflow.instructor_compensation.decision, decision);
      assert.equal(resaved.charge_waived_at, current.charge_waived_at);
      assert.equal(resaved.metadata.notes, 'עודכן');
    }
  });
});
