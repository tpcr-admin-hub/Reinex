/* eslint-env node */
/**
 * Edits of a waiting-list entry and of a service, against a real database (local Supabase stack): a
 * save based on a value somebody else changed is refused, a save of another field is not, and an id
 * in the body must belong to the org.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';

import services from '../../api/services/index.js';
import waitingList from '../../api/waiting-list/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');

const RUN_ID = `stale-edits-${Date.now()}-${randomBytes(3).toString('hex')}`;
const admin = { supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY };
const db = createActorClient(admin, { system: 'test_seed' });
let userId;
let token;
let home;
let other;
let serial = 0;
after(() => cleanupTestOrgs({ orgIds: [home?.id, other?.id], userIds: [userId] }));

async function insertRow(table, row) {
  const { data, error } = await db.from(table).insert(row).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

async function seedOrg(name) {
  const org = await insertRow('organizations', { name: `${RUN_ID}-${name}`, slug: `${RUN_ID}-${name}` });
  serial += 1;
  const client = await insertRow('client_profiles', {
    org_id: org.id, first_name: 'נועם', last_name: name, identity_number: `${String(Date.now()).slice(-6)}${String(serial).padStart(3, '0')}`,
  });
  const service = await insertRow('Services', { org_id: org.id, name: `שירות ${name}`, duration_minutes: 45 });
  return { id: org.id, client, service };
}

async function call(handler, method, body, bindingData = {}) {
  const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
  const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY }, log, res: null, bindingData };
  await handler(context, {
    method, headers: { authorization: `Bearer ${token}`, 'x-org-id': home.id }, query: {}, params: bindingData, body: { org_id: home.id, ...body },
  });
  const payload = context.res?.body;
  return { status: context.res?.status, body: typeof payload === 'string' ? JSON.parse(payload) : payload };
}
const editEntry = (entryId, body) => call(waitingList, 'PUT', body, { entryId });
const editService = (serviceId, body) => call(services, 'PUT', body, { serviceId });
const newEntry = () => insertRow('waiting_list_entries', {
  org_id: home.id, client_profile_id: home.client.id, desired_service_id: home.service.id, status: 'open', notes: 'בוקר בלבד',
});

before(async () => {
  home = await seedOrg('home');
  other = await seedOrg('other');
  const email = `${RUN_ID}@test.local`;
  const password = randomBytes(18).toString('base64url');
  const { data, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  userId = data.user.id;
  await insertRow('org_memberships', { org_id: home.id, user_id: userId, role: 'admin' });
  const { createClient } = await import('@supabase/supabase-js');
  const browser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const signedIn = await browser.auth.signInWithPassword({ email, password });
  if (signedIn.error) throw signedIn.error;
  token = signedIn.data.session.access_token;
});

describe('a stale edit', () => {
  it('does not reopen a waiting-list entry a colleague closed', async () => {
    const entry = await newEntry();
    assert.equal((await editEntry(entry.id, { status: 'closed', expected: { status: 'open' } })).status, 200);
    const stale = await editEntry(entry.id, { status: 'new', expected: { status: 'open' } });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.message, 'record_changed');
    assert.deepEqual(stale.body.fields, ['status']);
    assert.equal(stale.body.current.status, 'closed');
  });

  it('of another field of the same entry is saved, and leaves the status alone', async () => {
    const entry = await newEntry();
    await editEntry(entry.id, { status: 'closed', expected: { status: 'open' } });
    const saved = await editEntry(entry.id, { notes: 'אחר הצהריים', expected: { notes: 'בוקר בלבד' } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.status, 'closed');
    assert.equal(saved.body.notes, 'אחר הצהריים');
  });

  it('of a service name is refused, and a rename does not turn a disabled service on', async () => {
    const service = await insertRow('Services', { org_id: home.id, name: 'רכיבה', is_active: true });
    assert.equal((await editService(service.id, { is_active: false, expected: { is_active: true } })).status, 200);
    const renamed = await editService(service.id, { name: 'רכיבה טיפולית', expected: { name: 'רכיבה' } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.is_active, false);
    const stale = await editService(service.id, { name: 'רכיבה לילדים', expected: { name: 'רכיבה' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.current.name, 'רכיבה טיפולית');
  });

  it('of a service price is refused when the price in force today changed', async () => {
    const service = await insertRow('Services', { org_id: home.id, name: 'רכיבה במחיר' });
    const first = await editService(service.id, { default_customer_charge_amount: 15000, expected: { default_customer_charge_amount: null } });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const stale = await editService(service.id, { default_customer_charge_amount: 12000, expected: { default_customer_charge_amount: null } });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.deepEqual(stale.body.fields, ['default_customer_charge_amount']);
  });
});

describe('ids in a waiting-list body', () => {
  it('must be rows of the org, on a new entry and on an edit', async () => {
    const refused = await call(waitingList, 'POST', { client_profile_id: other.client.id, desired_service_id: home.service.id });
    assert.deepEqual([refused.status, refused.body.message], [400, 'invalid_client_profile_id']);
    const foreignService = await call(waitingList, 'POST', { client_profile_id: home.client.id, desired_service_id: other.service.id });
    assert.deepEqual([foreignService.status, foreignService.body.message], [400, 'invalid_service_id']);

    const entry = await newEntry();
    const edited = await editEntry(entry.id, { client_profile_id: other.client.id });
    assert.deepEqual([edited.status, edited.body.message], [400, 'invalid_client_profile_id']);
    const { data } = await db.from('waiting_list_entries').select('client_profile_id').eq('id', entry.id).single();
    assert.equal(data.client_profile_id, home.client.id);
  });

  it('of the org are accepted', async () => {
    const created = await call(waitingList, 'POST', { client_profile_id: home.client.id, desired_service_id: home.service.id });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  });
});
