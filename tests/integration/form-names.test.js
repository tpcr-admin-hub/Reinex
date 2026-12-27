/* eslint-env node */
/**
 * Form names in one org, against a real database (local Supabase stack): a name is used once, spaces and
 * letter case do not make another name, and forms that already share a name can still be saved.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import forms from '../../api/forms/index.js';
import { admin, call, cleanup, seedOrg } from './students-fixture.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

let org;
let other;
before(async () => { [org, other] = [await seedOrg('form-names'), await seedOrg('form-names-other')]; });
after(() => cleanupTestOrgs(cleanup));

const create = (name, inOrg = org) => call(forms, inOrg, 'POST', { body: { name } });
const rename = (id, name) => call(forms, org, 'PUT', { body: { id, name } });
const taken = (answer) => assert.deepEqual([answer.status, answer.body.message], [409, 'form_name_taken']);

describe('a form name', () => {
  it('is used once in an org, whatever its spaces and case, and is free in another org', async () => {
    const first = await create('Health form');
    assert.equal(first.status, 201, JSON.stringify(first.body));
    taken(await create('  health   FORM '));
    assert.equal((await create('Health form', other)).status, 201);
  });

  it('that is taken comes with the first free one', async () => {
    assert.equal((await create('Health form')).body.suggested_name, 'Health form 2');
    assert.equal((await create('Health form 2')).status, 201);
    assert.equal((await create('health form')).body.suggested_name, 'health form 3');
    assert.equal((await create('Health form 2')).body.suggested_name, 'Health form 3');
  });

  it('cannot be taken by a rename, and a form keeps its own name', async () => {
    const second = await create('שאלון שני');
    taken(await rename(second.body.id, 'Health form'));
    assert.equal((await rename(second.body.id, 'שאלון שני')).status, 200);
    assert.equal((await rename(second.body.id, 'שאלון שלישי')).status, 200);
  });

  it('that two older forms already share does not stop saving them', async () => {
    const { data, error } = await admin.from('forms').insert([1, 2].map(() => ({ org_id: org.orgId, name: 'כפול', form_schema: { sections: [] } }))).select('id');
    assert.equal(error, null);
    assert.equal((await rename(data[0].id, 'כפול')).status, 200);
  });
});

describe('a form for sending', () => {
  it('is never a session report, and a service that asks for reports gets the published ones', async () => {
    const { data, error } = await admin.from('forms').insert([['לשליחה', 'general'], ['דיווח', 'session_report']].map(([name, usage]) => ({
      org_id: org.orgId, name, form_usage: usage, form_schema: { sections: [] }, published_at: new Date().toISOString(), metadata: { published_form_schema: { sections: [] }, published_version: 1 },
    }))).select('id');
    assert.equal(error, null);
    const [general, report] = data.map((row) => row.id);
    const offered = async (query) => (await call(forms, org, 'GET', { query: { selection_mode: 'delivery', ...query } })).body.map((row) => row.id);
    const forClients = await offered({});
    assert.ok(forClients.includes(general) && !forClients.includes(report));
    assert.deepEqual(await offered({ form_usage: 'session_report' }), [report]);
  });
});
