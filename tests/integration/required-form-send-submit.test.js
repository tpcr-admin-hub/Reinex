/**
 * A required form sent to a client: the student must be of that client and org, and of two submits
 * at the same moment only the first is kept. Real database (local Supabase stack).
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import requiredForms from '../../api/student-required-forms/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg } from './students-fixture.js';

let org;
let form;
let service;

async function addStudent(owner, firstName) {
  const [profile] = await insertRows('client_profiles', [{ org_id: owner.orgId, first_name: firstName, last_name: 'בדיקה' }]);
  const [student] = await insertRows('students', [{ org_id: owner.orgId, client_profile_id: profile.id }]);
  return { clientProfileId: profile.id, studentId: student.id };
}

const send = (clientProfileId, studentId) => call(requiredForms, org, 'POST', {
  params: { action: 'send' },
  body: {
    service_id: service.id, form_id: form.id, client_profile_id: clientProfileId, student_id: studentId,
    delivery_method: 'whatsapp', phone: '0500000011',
  },
});

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('required-form');
  const schema = { sections: [{ id: 's1', title: 'פרטים', items: [{ id: 'q1', type: 'text', label: 'הערה' }] }] };
  [form] = await insertRows('forms', [{
    org_id: org.orgId, name: 'הצהרה', form_usage: 'required_form', form_schema: schema, is_active: true,
    published_at: new Date().toISOString(), metadata: { published_form_schema: schema, published_version: 1 },
  }]);
  [service] = await insertRows('Services', [{
    org_id: org.orgId, name: 'רכיבה', duration_minutes: 45, required_forms: [{ id: 'rf-1', form_id: form.id, label: 'הצהרה' }],
  }]);
});

test('a student of another org, or of another client, is refused', async () => {
  const outsider = await addStudent(await seedOrg('required-form-other'), 'אחר');
  const first = await addStudent(org, 'ראשון');
  const second = await addStudent(org, 'שני');
  for (const studentId of [outsider.studentId, second.studentId]) {
    const sent = await send(first.clientProfileId, studentId);
    assert.deepEqual([sent.status, sent.body.message], [404, 'student_not_found'], explain(sent));
  }
  assert.equal((await rowsOf('form_submissions', org.orgId)).length, 0);
});

test('of two submits at the same moment one is kept', async () => {
  const client = await addStudent(org, 'שלישי');
  const sent = await send(client.clientProfileId, client.studentId);
  assert.equal(sent.status, 200, explain(sent));
  const submit = (text) => call(requiredForms, org, 'POST', {
    params: { action: 'submit' }, body: { invite_token: sent.body.invite_token, answers: { q1: text } },
  });
  const results = await Promise.all([submit('א'), submit('ב')]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409], results.map(explain).join('\n'));
  const [row] = await rowsOf('form_submissions', org.orgId, { client_profile_id: client.clientProfileId });
  assert.equal(row.answers.q1, results[0].status === 200 ? 'א' : 'ב');
});
