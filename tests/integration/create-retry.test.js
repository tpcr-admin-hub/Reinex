/* eslint-env node */
/**
 * When creating a record fails in the middle, the user tries again. The second attempt must leave one
 * record: either the first attempt left nothing behind, or it answered that the record was saved.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';

import clientProfiles from '../../api/client-profiles/index.js';
import formSubmissions from '../../api/form-submissions/index.js';
import services from '../../api/services/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg, startProxy } from './students-fixture.js';

let org;
let proxy;
let failing = () => false;
before(async () => {
  org = await seedOrg('create-retry');
  proxy = await startProxy((method, path) => failing(method, path));
});
beforeEach(() => { failing = () => false; });
after(async () => {
  await proxy?.close();
  await cleanupTestOrgs(cleanup);
});

const post = (handler, body) => call(handler, org, 'POST', { body, supabaseUrl: proxy.url });

it('a service whose price was not saved is not left without one', async () => {
  const create = () => post(services, { name: 'רכיבה', duration_minutes: 45, default_customer_charge_amount: 15000 });
  failing = (method, path) => method === 'POST' && path.includes('/service_price_history');
  const failed = await create();
  assert.equal(failed.status, 500, explain(failed));
  assert.deepEqual(await rowsOf('Services', org.orgId), []);
  // The answer of a saved service needs no further read of the price.
  failing = (method, path) => method === 'GET' && path.includes('/service_price_history');
  const saved = await create();
  assert.equal(saved.status, 201, explain(saved));
  assert.equal(saved.body.default_customer_charge_amount, 15000);
  assert.deepEqual(saved.body.price_versions.map((row) => [row.effective_date, row.amount]), [['2000-01-01', 15000]]);
});

it('a form whose link or code was not made is not listed as sent', async () => {
  const [form] = await insertRows('forms', [{
    org_id: org.orgId, name: 'כללי', form_usage: 'general', form_schema: { sections: [] }, is_active: true,
    published_at: new Date().toISOString(), metadata: { published_form_schema: { sections: [] } },
  }]);
  const [client] = await insertRows('client_profiles', [{ org_id: org.orgId, first_name: 'נועם', last_name: 'בדיקה', identity_number: '10012', phone: '0500000016' }]);
  const send = () => post(formSubmissions, { form_id: form.id, client_profile_id: client.id, delivery_method: 'whatsapp' });
  for (const table of ['otp_challenges', 'active_routing']) {
    failing = (method, path) => method === 'POST' && path.includes(`/${table}`);
    const failed = await send();
    assert.equal(failed.status, 500, `${table}: ${explain(failed)}`);
    assert.deepEqual(await rowsOf('form_submissions', org.orgId), [], table);
    assert.deepEqual(await rowsOf('otp_challenges', org.orgId), [], table);
  }
  failing = () => false;
  const sent = await send();
  assert.equal(sent.status, 201, explain(sent));
  assert.equal((await rowsOf('form_submissions', org.orgId)).length, 1);
});

it('a client that was saved is answered as saved, also when reading the card back failed', async () => {
  failing = (method, path) => method === 'GET' && path.includes('/client_status_today');
  const saved = await post(clientProfiles, { first_name: 'רוני', last_name: 'בדיקה', phone: '0500000017' });
  assert.equal(saved.status, 201, explain(saved));
  assert.deepEqual([saved.body.action, saved.body.first_name, saved.body.is_active], ['created', 'רוני', true]);
  const rows = await rowsOf('client_profiles', org.orgId, { first_name: 'רוני' });
  assert.deepEqual(rows.map((row) => row.id), [saved.body.id]);
});
