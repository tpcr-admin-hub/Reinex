/**
 * Creating and editing a student against a local Supabase stack: create_student, create_students,
 * update_student, ensure_student_for_client_profile and change_student_tags, through the handlers
 * that call them. Each user operation is one transaction: all of it is saved, or none.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Run: node --test tests/integration/students-write.test.js
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import studentsListHandler from '../../api/students-list/index.js';
import bulkCreateHandler from '../../api/students-bulk-create/index.js';
import maintenanceExportHandler from '../../api/students-maintenance-export/index.js';
import maintenanceImportHandler from '../../api/students-maintenance-import/index.js';
import guardiansHandler from '../../api/guardians/index.js';
import tagsHandler from '../../api/settings-student-tags/index.js';
import { ensureStudentForClientProfile } from '../../api/_shared/client-profiles.js';
import { todayKey } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, seedMember, seedOrg } from './students-fixture.js';

after(() => cleanupTestOrgs(cleanup));

let org;
let otherOrg;
let nextIdentity = 100000000;
const identity = () => String((nextIdentity += 1));

const newStudent = (extra = {}) => ({
  first_name: 'נועם', last_name: 'כהן', identity_number: identity(), phone: '0501234567', ...extra,
});
const create = (body, as = org) => call(studentsListHandler, as, 'POST', { body });
const update = (studentId, body, as = org) => call(studentsListHandler, as, 'PUT', { body, params: { studentId } });

async function created(extra) {
  const result = await create(newStudent(extra));
  assert.equal(result.status, 201, explain(result));
  return result.body;
}

before(async () => {
  org = await seedOrg('students-write');
  otherOrg = await seedOrg('students-write-other');
});

describe('creating a student', () => {
  it('saves the profile, the student, the status, the price and the guardian together', async () => {
    const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'דנה', last_name: 'כהן', phone: '0521111111' }]);
    const student = await created({
      is_active: false, special_rate: 9000, medical_provider: 'מכבי',
      guardian_id: guardian.id, guardian_relationship: 'mother',
    });
    assert.equal(student.is_active, false);
    assert.equal(student.special_rate, 9000);
    assert.equal(student.medical_provider, 'מכבי');
    assert.equal(student.guardian.id, guardian.id);
    assert.equal(student.guardian.relationship, 'mother');
    const history = await rowsOf('client_settings_history', org.orgId, { client_profile_id: student.client_profile_id });
    assert.deepEqual(
      history.map((row) => [row.setting_key, row.effective_date]).sort(),
      [['price', '2000-01-01'], ['status', todayKey()]],
    );
    assert.ok(history.every((row) => row.created_by === org.userId));
  });

  it('a guardian of another organisation is refused and nothing is saved', async () => {
    const [foreign] = await insertRows('guardians', [{ org_id: otherOrg.orgId, first_name: 'זר', last_name: 'זר' }]);
    const body = newStudent({ guardian_id: foreign.id, guardian_relationship: 'father' });
    const result = await create(body);
    assert.equal(result.status, 400, explain(result));
    assert.equal(result.body.message, 'guardian_not_found');
    assert.deepEqual(await rowsOf('client_profiles', org.orgId, { identity_number: body.identity_number }), []);
  });

  it('a repeated request returns the same student; two at the same time create one', async () => {
    const body = newStudent({ idempotency_key: crypto.randomUUID() });
    const [first, second] = await Promise.all([create(body), create(body)]);
    assert.deepEqual([first.status, second.status].sort(), [200, 201], `${explain(first)} ${explain(second)}`);
    assert.equal(first.body.id, second.body.id);
    const third = await create(body);
    assert.equal(third.status, 200, explain(third));
    assert.equal(third.body.already_created, true);
    assert.equal(third.body.id, first.body.id);
    assert.equal((await rowsOf('client_profiles', org.orgId, { identity_number: body.identity_number })).length, 1);
  });

  it('the same identity number at the same time: one is created, the other is a duplicate', async () => {
    const body = newStudent();
    const results = await Promise.all([create(body), create(body)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409], results.map(explain).join(' '));
    const refused = results.find((result) => result.status === 409);
    assert.equal(refused.body.message, 'duplicate_identity_number');
    assert.equal(refused.body.student.identity_number, body.identity_number);
  });

  it('refuses an idempotency key that is not an id, and a tag that is not an id', async () => {
    const badKey = await create(newStudent({ idempotency_key: 'again' }));
    assert.equal(badKey.status, 400);
    assert.equal(badKey.body.message, 'invalid_idempotency_key');
    const badTag = await create(newStudent({ tags: ['רוכב'] }));
    assert.equal(badTag.status, 400);
    assert.equal(badTag.body.message, 'invalid tags');
  });
});

describe('a client profile that becomes a student', () => {
  it('links the earlier rows of its organisation, also when the student already exists', async () => {
    const [profile] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'גל', last_name: 'לוי' }]);
    const [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה', duration_minutes: 45 }]);
    const [employee] = await insertRows('Employees', [{ org_id: org.orgId, first_name: 'רון', last_name: 'מדריך', employee_id: crypto.randomUUID() }]);
    const [lesson] = await insertRows('lesson_instances', [{
      org_id: org.orgId, datetime_start: '2027-01-04T08:00:00Z', duration_minutes: 45, status: 'scheduled',
      instructor_employee_id: employee.id, service_id: service.id, created_source: 'one_time',
    }]);
    const participant = async (startsAt) => {
      const target = startsAt
        ? (await insertRows('lesson_instances', [{ ...lesson, id: crypto.randomUUID(), datetime_start: startsAt }]))[0]
        : lesson;
      return (await insertRows('lesson_participants', [{
        org_id: org.orgId, lesson_instance_id: target.id, client_profile_id: profile.id, participant_status: 'scheduled',
      }]))[0];
    };
    const entry = async () => (await insertRows('waiting_list_entries', [{
      org_id: org.orgId, client_profile_id: profile.id, desired_service_id: service.id,
    }]))[0];
    const linkedTo = async (table, id) => (await rowsOf(table, org.orgId, { id }))[0].student_id;

    const before1 = [await participant(), await entry()];
    const first = await ensureStudentForClientProfile(admin, org.orgId, profile.id);
    assert.equal(first.created, true);
    assert.equal(await linkedTo('lesson_participants', before1[0].id), first.student.id);
    assert.equal(await linkedTo('waiting_list_entries', before1[1].id), first.student.id);

    const later = await participant('2027-01-05T08:00:00Z');
    const again = await ensureStudentForClientProfile(admin, org.orgId, profile.id);
    assert.equal(again.created, false);
    assert.equal(again.student.id, first.student.id);
    assert.equal(await linkedTo('lesson_participants', later.id), first.student.id);
  });

  it('a profile of another organisation is not found and nothing is written', async () => {
    const [profile] = await insertRows('client_profiles', [{ org_id: otherOrg.orgId, first_name: 'א', last_name: 'ב' }]);
    assert.deepEqual(
      await ensureStudentForClientProfile(admin, org.orgId, profile.id),
      { student: null, created: false, error: 'client_profile_not_found' },
    );
    assert.deepEqual(await rowsOf('students', otherOrg.orgId, { client_profile_id: profile.id }), []);
  });
});

describe('editing a student', () => {
  it('changes only the fields that were sent', async () => {
    const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'דנה', last_name: 'לוי' }]);
    const student = await created({ is_active: false, special_rate: 8000, guardian_id: guardian.id, guardian_relationship: 'mother' });
    const history = await rowsOf('client_settings_history', org.orgId, { client_profile_id: student.client_profile_id });

    const result = await update(student.id, { notes_internal: 'רוכב/ת מתקדמ/ת' });
    assert.equal(result.status, 200, explain(result));
    assert.equal(result.body.notes_internal, 'רוכב/ת מתקדמ/ת');
    assert.equal(result.body.is_active, false);
    assert.equal(result.body.special_rate, 8000);
    assert.equal(result.body.guardian.id, guardian.id);
    assert.equal(result.body.phone, student.phone);
    assert.equal(result.body.status_change, null);
    assert.deepEqual(await rowsOf('client_settings_history', org.orgId, { client_profile_id: student.client_profile_id }), history);
    assert.equal(result.body.metadata.created_by, org.userId, 'the metadata of the creation stays');
  });

  it('a stale form is refused with version_conflict, whatever moved: name, price, status or guardian', async () => {
    const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'שי', last_name: 'לוי' }]);
    const student = await created();
    let current = student;
    for (const change of [
      { first_name: 'עומר' },
      { special_rate: 7000 },
      { is_active: false },
      { guardian_id: guardian.id, guardian_relationship: 'other' },
    ]) {
      const saved = await update(student.id, { ...change, expected_updated_at: current.updated_at });
      assert.equal(saved.status, 200, explain(saved));
      assert.notEqual(saved.body.updated_at, current.updated_at, JSON.stringify(change));
      const stale = await update(student.id, { last_name: 'ישן', expected_updated_at: current.updated_at });
      assert.equal(stale.status, 409, explain(stale));
      assert.equal(stale.body.message, 'version_conflict');
      current = saved.body;
    }
    const suspended = await call(studentsListHandler, org, 'PATCH', { body: { is_active: true }, params: { studentId: student.id } });
    assert.equal(suspended.status, 200, explain(suspended));
    assert.equal((await update(student.id, { last_name: 'ישן', expected_updated_at: current.updated_at })).status, 409);
    const fresh = await update(student.id, { last_name: 'חדש', expected_updated_at: suspended.body.updated_at });
    assert.equal(fresh.status, 200, explain(fresh));
  });

  it('writes a price version only when it changes the price on its date', async () => {
    const student = await created({ special_rate: 8000 });
    const versions = async () => (await rowsOf('client_settings_history', org.orgId, { client_profile_id: student.client_profile_id, setting_key: 'price' }))
      .map((row) => [row.effective_date, row.settings_value.amount]).sort();
    await update(student.id, { special_rate: 8000, special_rate_effective_date: '2027-05-01' });
    assert.deepEqual(await versions(), [['2000-01-01', 8000]]);
    const planned = await update(student.id, { special_rate: 9500, special_rate_effective_date: '2027-05-01' });
    assert.deepEqual([planned.body.special_rate, planned.body.special_rate_next, planned.body.special_rate_next_on], [8000, 9500, '2027-05-01']);
    await update(student.id, { special_rate: null, special_rate_effective_date: '2027-06-01' });
    assert.deepEqual(await versions(), [['2000-01-01', 8000], ['2027-05-01', 9500], ['2027-06-01', null]]);
    const refused = await update(student.id, { special_rate: 90.5 });
    assert.equal(refused.status, 400, explain(refused));
  });

  it('a refused guardian leaves the other fields unsaved', async () => {
    const student = await created();
    const result = await update(student.id, { first_name: 'אחר', guardian_id: crypto.randomUUID(), guardian_relationship: 'father' });
    assert.equal(result.status, 400, explain(result));
    assert.equal(result.body.message, 'guardian_not_found');
    assert.equal((await rowsOf('client_profiles', org.orgId, { id: student.client_profile_id }))[0].first_name, student.first_name);
  });

  it('replaces the primary guardian, changes the relationship, and removes the link', async () => {
    const guardians = await insertRows('guardians', [
      { org_id: org.orgId, first_name: 'א', last_name: 'א' }, { org_id: org.orgId, first_name: 'ב', last_name: 'ב' },
    ]);
    const student = await created({ guardian_id: guardians[0].id, guardian_relationship: 'mother' });
    const links = () => rowsOf('client_guardians', org.orgId, { client_profile_id: student.client_profile_id });
    await update(student.id, { guardian_id: guardians[1].id, guardian_relationship: 'father' });
    assert.deepEqual((await links()).map((link) => [link.guardian_id, link.relationship]), [[guardians[1].id, 'father']]);
    await update(student.id, { guardian_id: guardians[1].id, guardian_relationship: 'other' });
    assert.deepEqual((await links()).map((link) => [link.guardian_id, link.relationship]), [[guardians[1].id, 'other']]);
    const removed = await update(student.id, { guardian_id: null });
    assert.equal(removed.body.guardian, null);
    assert.deepEqual(await links(), []);
  });

  it('refuses an identity number that another client has', async () => {
    const [one, two] = [await created(), await created()];
    const result = await update(two.id, { identity_number: one.identity_number });
    assert.equal(result.status, 409, explain(result));
    assert.equal(result.body.message, 'duplicate_identity_number');
    assert.equal(result.body.student.id, one.id);
  });

  it('a student of another organisation is not found', async () => {
    const student = await created();
    assert.equal((await update(student.id, { first_name: 'זר' }, otherOrg)).status, 404);
  });
});

describe('creating students from a file', () => {
  const csv = (rows) => ['שם פרטי,שם משפחה,מספר זהות,טלפון,שם פרטי אפוטרופוס,טלפון אפוטרופוס,קשר לתלמיד,פעיל', ...rows].join('\n');

  it('creates every good row whole, with siblings sharing one new guardian', async () => {
    const ids = [identity(), identity(), identity()];
    const taken = (await created()).identity_number;
    const result = await call(bulkCreateHandler, org, 'POST', { body: { csv_text: csv([
      `אח,בכור,${ids[0]},,הורה,0533333333,אמא,כן`,
      `אח,צעיר,${ids[1]},,הורה,0533333333,אמא,לא`,
      `ללא,הורה,${ids[2]},0544444444,,,,כן`,
      `כבר,קיים,${taken},0544444444,,,,כן`,
    ]) } });
    assert.equal(result.status, 200, explain(result));
    assert.equal(result.body.created_count, 3, explain(result));
    assert.deepEqual(result.body.failed.map((row) => row.code), ['duplicate_identity_number']);
    const guardians = await rowsOf('guardians', org.orgId, { phone: '0533333333' });
    assert.equal(guardians.length, 1);
    assert.equal((await rowsOf('client_guardians', org.orgId, { guardian_id: guardians[0].id })).length, 2);
  });

  it('500 rows, each with an existing guardian', async () => {
    const phones = Array.from({ length: 500 }, (_, index) => `050${String(2000000 + index)}`);
    await insertRows('guardians', phones.map((phone) => ({ org_id: org.orgId, first_name: 'הורה', phone })));
    const result = await call(bulkCreateHandler, org, 'POST', { body: { csv_text: csv(
      phones.map((phone, index) => `תלמיד,${index},${identity()},,הורה,${phone},אבא,כן`),
    ) } });
    assert.equal(result.status, 200, explain({ ...result, body: result.body?.failed || result.body }));
    assert.equal(result.body.created_count, 500);
  });
});

describe('the maintenance file', () => {
  const importCsv = (text) => call(maintenanceImportHandler, org, 'POST', { body: { csv_text: text } });

  it('changes the sent columns and keeps the student metadata; an inactive status is recorded', async () => {
    const student = await created();
    await update(student.id, { intake_notes: 'שיחת היכרות' });
    const result = await importCsv(`student_id,notes,is_active,instructor,day\n${student.id},הערה חדשה,לא,מדריך כלשהו,שני`);
    assert.equal(result.status, 200, explain(result));
    const after = await call(studentsListHandler, org, 'GET', { params: { studentId: student.id } });
    assert.equal(after.body.notes_internal, 'הערה חדשה');
    assert.equal(after.body.is_active, false);
    assert.equal(after.body.metadata.intake_notes, 'שיחת היכרות');
  });

  it('a file that was exported and imported back changes nothing, also with a note of several lines', async () => {
    const student = await created();
    const notes = '=שורה ראשונה, עם "מרכאות"\nשורה שנייה\n- שורה שלישית';
    await update(student.id, { notes_internal: notes });
    const file = await call(maintenanceExportHandler, org, 'GET');
    assert.equal(file.status, 200, explain(file));
    const text = Buffer.from(file.body).toString('utf8');
    assert.ok(text.includes("\"'=שורה ראשונה"), 'the note is not a formula in the file');
    const before = await rowsOf('client_profiles', org.orgId, { id: student.client_profile_id });
    const result = await importCsv(text);
    assert.equal(result.status, 200, explain(result));
    assert.deepEqual(result.body.failed, [], explain(result));
    const after = await call(studentsListHandler, org, 'GET', { params: { studentId: student.id } });
    assert.equal(after.body.notes_internal, notes);
    const [profile] = await rowsOf('client_profiles', org.orgId, { id: student.client_profile_id });
    assert.deepEqual([profile.first_name, profile.last_name, profile.phone], [before[0].first_name, before[0].last_name, before[0].phone]);
    assert.deepEqual((await importCsv('student_id,notes\n1,"לא נסגר')).body.message, 'malformed_csv');
  });

  it('refuses the identity number of another client', async () => {
    const [one, two] = [await created(), await created()];
    const result = await importCsv(`student_id,national_id\n${two.id},${one.identity_number}`);
    assert.equal(result.status, 200, explain(result));
    assert.equal(result.body.failed.length, 1, explain(result));
    assert.equal((await rowsOf('client_profiles', org.orgId, { id: two.client_profile_id }))[0].identity_number, two.identity_number);
  });
});

describe('guardians', () => {
  it('are for the office: an instructor gets 403 on every method', async () => {
    const instructor = await seedMember(org, 'member', 'students-write-instructor');
    const office = await seedMember(org, 'office', 'students-write-office');
    const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'הורה', last_name: 'פרטי', phone: '0525555555' }]);
    const params = { id: guardian.id };
    for (const [method, options] of [
      ['GET', {}],
      ['POST', { body: { first_name: 'א', last_name: 'ב', phone: '0526666666' } }],
      ['PUT', { body: { first_name: 'שונה' }, params }],
      ['DELETE', { params }],
    ]) {
      const result = await call(guardiansHandler, instructor, method, options);
      assert.equal(result.status, 403, `${method} ${explain(result)}`);
    }
    assert.equal((await rowsOf('guardians', org.orgId, { id: guardian.id }))[0].first_name, 'הורה');
    assert.equal((await call(guardiansHandler, office, 'GET')).status, 200);
  });

  it('lists every guardian, refuses an invalid phone and stores the validated value', async () => {
    const total = (await rowsOf('guardians', org.orgId)).length;
    assert.ok(total > 450);
    const list = await call(guardiansHandler, org, 'GET');
    assert.equal(list.status, 200, explain({ ...list, body: null }));
    assert.equal((Array.isArray(list.body) ? list.body : list.body.guardians).length, total);

    const bad = await call(guardiansHandler, org, 'POST', { body: { first_name: 'א', last_name: 'ב', phone: '12' } });
    assert.equal(bad.status, 400, explain(bad));
    const good = await call(guardiansHandler, org, 'POST', { body: { first_name: 'א', last_name: 'ב', phone: '="527777777"' } });
    assert.equal(good.status, 201, explain(good));
    assert.equal((await rowsOf('guardians', org.orgId, { first_name: 'א', last_name: 'ב' })).some((row) => row.phone === '0527777777'), true);
  });
});

describe('the tag catalog', () => {
  const tags = (method, body, as = org) => call(tagsHandler, as, method, { body });

  it('two users adding a tag at the same time both keep it', async () => {
    const results = await Promise.all([tags('POST', { name: 'מתחיל' }), tags('POST', { name: 'מתקדם' })]);
    assert.ok(results.every((result) => [200, 201].includes(result.status)), results.map(explain).join(' '));
    const list = await call(tagsHandler, org, 'GET');
    assert.deepEqual(list.body.tags.map((tag) => tag.name).sort(), ['מתחיל', 'מתקדם'].sort());
  });

  it('renames by id, refuses a taken name, and deletes from the catalog and from every client', async () => {
    const list = (await call(tagsHandler, org, 'GET')).body.tags;
    const beginner = list.find((tag) => tag.name === 'מתחיל');
    const advanced = list.find((tag) => tag.name === 'מתקדם');
    const student = await created({ tags: [beginner.id, advanced.id] });

    const taken = await tags('PUT', { tag_id: beginner.id, name: 'מתקדם' });
    assert.equal(taken.status, 409, explain(taken));
    const renamed = await tags('PUT', { tag_id: beginner.id, name: 'רוכב חדש' });
    assert.equal(renamed.status, 200, explain(renamed));
    assert.deepEqual(renamed.body.updated, { ...beginner, name: 'רוכב חדש' });
    assert.equal((await tags('PUT', { tag_id: crypto.randomUUID(), name: 'אין' })).status, 404);

    const deleted = await tags('DELETE', { tag_id: beginner.id });
    assert.equal(deleted.status, 200, explain(deleted));
    assert.equal(deleted.body.students_updated, 1);
    assert.deepEqual(deleted.body.tags.map((tag) => tag.id), [advanced.id]);
    assert.deepEqual((await rowsOf('client_profiles', org.orgId, { id: student.client_profile_id }))[0].tags, [advanced.id]);
    const again = await tags('DELETE', { tag_id: beginner.id });
    assert.equal(again.status, 200, explain(again));
    assert.equal(again.body.deleted, null);
  });

  it('is changed by an admin only', async () => {
    const instructor = await seedMember(org, 'member', 'students-write-tags');
    assert.equal((await tags('DELETE', { tag_id: crypto.randomUUID() }, instructor)).status, 403);
  });
});
