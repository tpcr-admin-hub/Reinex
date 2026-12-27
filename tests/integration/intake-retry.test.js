/* eslint-env node */
/**
 * A family that fills in a form either gets it accepted or can send it again. When the waiting list
 * entry could not be saved, the form opens again and the second submit writes one entry. When only the
 * clean-up after a saved form failed, the family is told that it was received.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import formSubmissions from '../../api/form-submissions/index.js';
import intake from '../../api/waiting-list-intake/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, rowsOf, seedOrg, startProxy } from './students-fixture.js';

let org;
let proxy;
let failing = () => false;
const forms = {};
let service;
after(async () => {
  await proxy?.close();
  await cleanupTestOrgs(cleanup);
});
before(async () => {
  org = await seedOrg('intake-retry');
  proxy = await startProxy((method, path) => failing(method, path));
  for (const usage of ['waiting_list_intake', 'general']) {
    [forms[usage]] = await insertRows('forms', [{
      org_id: org.orgId, name: usage, form_usage: usage, form_schema: { sections: [] }, is_active: true,
      published_at: new Date().toISOString(), metadata: { published_form_schema: { sections: [] } },
    }]);
  }
  [service] = await insertRows('Services', [{ org_id: org.orgId, name: 'רכיבה', duration_minutes: 45 }]);
});

const invite = async (identityNumber) => {
  const sent = await call(intake, org, 'POST', {
    params: { action: 'send' },
    body: {
      form_id: forms.waiting_list_intake.id, desired_service_id: service.id, delivery_method: 'whatsapp',
      student_first_name: 'נועם', student_last_name: 'בדיקה', identity_number: identityNumber, phone: '0500000014',
    },
  });
  assert.equal(sent.status, 200, explain(sent));
  const submit = () => call(intake, org, 'POST', {
    supabaseUrl: proxy.url,
    params: { action: 'submit' },
    body: {
      invite_token: sent.body.invite_token,
      intake: {
        student_first_name: 'נועם', student_last_name: 'בדיקה', contact_relationship: 'self', phone: '0500000014', identity_number: identityNumber,
        payment_path_intent: 'private', preferred_days: [1], preferred_times: [{ day: 1, ranges: [{ start: '08:00', end: '12:00' }] }],
      },
    },
  });
  const entries = () => rowsOf('waiting_list_entries', org.orgId, { client_profile_id: sent.body.client_profile_id });
  return { submit, entries };
};

it('a waiting list entry that could not be saved leaves the form open for a second submit', async () => {
  const { submit, entries } = await invite('10009');
  failing = (method, path) => method !== 'GET' && path.includes('/waiting_list_entries');
  const failed = await submit();
  assert.equal(failed.status, 500, explain(failed));
  failing = () => false;
  const again = await submit();
  assert.equal(again.status, 200, explain(again));
  const rows = await entries();
  assert.deepEqual(rows.map((row) => [row.status, row.preferred_days]), [['new', [1]]]);
  assert.equal((await submit()).status, 404, 'the link ends with the form');
});

it('a form that was saved is received, also when removing its link failed', async () => {
  const { submit, entries } = await invite('10010');
  failing = (method, path) => method === 'DELETE' && path.includes('/active_routing');
  const saved = await submit();
  assert.equal(saved.status, 200, explain(saved));
  assert.equal((await entries()).length, 1);

  failing = () => false;
  const [client] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'כללי', last_name: 'בדיקה', identity_number: '10011', phone: '0500000015' }]);
  const sent = await call(formSubmissions, org, 'POST', { body: { form_id: forms.general.id, client_profile_id: client.id, delivery_method: 'whatsapp' } });
  assert.ok(sent.status < 300, explain(sent));
  const { submission_id, otp } = sent.body;
  await call(formSubmissions, org, 'POST', { params: { action: 'verify' }, body: { submission_id, otp } });
  failing = (method, path) => (method === 'DELETE' && path.includes('/active_routing')) || (method === 'PATCH' && path.includes('/otp_challenges'));
  const general = await call(formSubmissions, org, 'PUT', { supabaseUrl: proxy.url, params: { action: 'submit' }, body: { submission_id, otp, answers: {} } });
  assert.equal(general.status, 200, explain(general));
  const { data } = await admin.from('form_submissions').select('submitted_at').eq('id', submission_id).single();
  assert.ok(data.submitted_at);
});
