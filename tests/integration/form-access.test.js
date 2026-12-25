/* eslint-env node */
/**
 * The code of a sent form, against a real database (local Supabase stack): wrong codes are counted one by
 * one, also when they arrive together; too many lock the link and never delete it; and a code opens
 * only its own submission.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';

import formSubmissions from '../../api/form-submissions/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY of the local stack.');

const RUN_ID = `form-access-${Date.now()}-${randomBytes(3).toString('hex')}`;
const db = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const CODE = '482913';
const WRONG = '111111';
let org;
let formId;
let serial = 0;
after(() => cleanupTestOrgs({ orgIds: [org?.id] }));

async function insertRow(table, row) {
  const { data, error } = await db.from(table).insert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

/** A pending submission of a new client, with one sent link for each code. */
async function sendForm(codes = [CODE]) {
  serial += 1;
  const identityNumber = `${String(Date.now()).slice(-6)}${String(serial).padStart(3, '0')}`;
  const client = await insertRow('client_profiles', { org_id: org.id, first_name: 'נועם', last_name: 'בדיקה', identity_number: identityNumber });
  const submission = await insertRow('form_submissions', {
    org_id: org.id, form_id: formId, client_profile_id: client.id, answers: {}, otp_metadata: {}, metadata: { workflow_status: 'pending' },
  });
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  for (const code of codes) {
    await insertRow('otp_challenges', {
      org_id: org.id, client_profile_id: client.id, channel: 'email', destination: 'a@test.local', expires_at: expiresAt,
      token_hash: createHash('sha256').update(code).digest('hex'), metadata: { submission_id: submission.id },
    });
    await insertRow('active_routing', {
      org_id: org.id, category: 'form_submission', expires_at: expiresAt,
      routing_info: { access_identity_number: identityNumber, client_profile_id: client.id, submission_id: submission.id },
    });
  }
  return { identityNumber, submissionId: submission.id };
}

async function call(action, body) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log, res: null, bindingData: { action } };
  await formSubmissions(context, { method: action === 'submit' ? 'PUT' : 'POST', headers: {}, query: {}, params: {}, body });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}
const verify = (form, otp) => call('verify', { identity_number: form.identityNumber, otp });
const submit = (form, otp) => call('submit', { submission_id: form.submissionId, otp, answers: {} });

async function routesOf(form) {
  const { data, error } = await db.from('active_routing').select('*').eq('org_id', org.id)
    .contains('routing_info', { submission_id: form.submissionId });
  if (error) throw error;
  return data;
}
async function setRoutes(form, change) {
  const { error } = await db.from('active_routing').update(change).eq('org_id', org.id)
    .contains('routing_info', { submission_id: form.submissionId });
  if (error) throw error;
}

before(async () => {
  org = await insertRow('organizations', { name: RUN_ID, slug: RUN_ID });
  const schema = { sections: [] };
  formId = (await insertRow('forms', {
    org_id: org.id, name: 'טופס', form_schema: schema, metadata: { published_form_schema: schema, published_version: 1 },
  })).id;
});

describe('the code of a sent form', () => {
  it('opens and submits its form, and then every link of the submission ends', async () => {
    const form = await sendForm();
    const opened = await verify(form, CODE);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.submission_id, form.submissionId);
    const saved = await submit(form, CODE);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(await routesOf(form), []);
    const again = await submit(form, CODE);
    assert.equal(again.status, 409);
    assert.match(JSON.stringify(again.body), /submission_already_finalized/);
    assert.deepEqual(await routesOf(form), []);
  });

  it('counts wrong codes that arrive together one by one and locks the link after five', async () => {
    const form = await sendForm();
    const answers = await Promise.all(Array.from({ length: 12 }, () => verify(form, WRONG)));
    assert.equal(answers.filter((answer) => answer.status === 401).length, 4);
    assert.equal(answers.filter((answer) => answer.status === 429).length, 8);
    const [route] = await routesOf(form);
    assert.equal(route.failed_attempts, 5);
    assert.ok(new Date(route.locked_until) > new Date(Date.now() + 10 * 60_000));
    assert.equal((await verify(form, CODE)).status, 429, 'the right code waits too');
    assert.equal((await submit(form, CODE)).status, 429, 'the count is shared with the submit');
  });

  it('opens again when the lock ends, and stays locked after twenty wrong codes', async () => {
    const form = await sendForm();
    await setRoutes(form, { failed_attempts: 5, locked_until: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await verify(form, CODE)).status, 200);
    await setRoutes(form, { failed_attempts: 19 });
    assert.equal((await submit(form, WRONG)).status, 429);
    const [route] = await routesOf(form);
    assert.equal(route.locked_until, route.expires_at);
  });

  it('a link sent again has its own code and count, and the earlier one still opens', async () => {
    const form = await sendForm([CODE, '605040']);
    assert.equal((await verify(form, CODE)).status, 200);
    assert.equal((await verify(form, '605040')).status, 200);
  });

  it('is refused for another submission, and the check needs a link', async () => {
    const [first, second] = [await sendForm(), await sendForm(['737373'])];
    assert.equal((await submit(first, '737373')).status, 401);
    assert.equal((await submit(second, '737373')).status, 200);
    const { error } = await db.rpc('claim_form_access', { p_match: {}, p_code_hash: 'x' });
    assert.ok(error);
  });
});
