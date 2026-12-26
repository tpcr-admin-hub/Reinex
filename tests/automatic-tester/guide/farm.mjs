/**
 * The example farm of the user guide, on the local Supabase only: its owner, and at the end its removal.
 * Everything else is done through the screens, in the order people really use them. All names are invented.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { STATE } from './shoot.mjs';

const { createClient } = createRequire(new URL('../../../package.json', import.meta.url))('@supabase/supabase-js');
if (!/127\.0\.0\.1|localhost/.test(process.env.SUPABASE_URL || '')) throw new Error('The guide runs on the local Supabase only.');
const { createActorClient } = await import('../../../api/_shared/history-actor.js');
export const db = createActorClient(
  { supabaseUrl: process.env.SUPABASE_URL, serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY },
  { system: 'test_seed' },
);
const auth = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }).auth;

export const FARM = 'חוות אורן';
export const OWNER = 'gil.owner@example.test';
export const OFFICE = 'rachel.office@example.test';
export const INSTRUCTOR = 'shira.instructor@example.test';

const file = path.join(STATE, 'farm.json');
export const saved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
export const save = (values) => fs.writeFileSync(file, JSON.stringify({ ...saved(), ...values }));

export async function ok(query) {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data;
}

export async function users() {
  const { data, error } = await auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  return data.users;
}

/** The details a person fills once; the identity number is not typed in any screen. */
export async function completeProfile(email, firstName, lastName, phone) {
  const user = (await users()).find((row) => row.email === email);
  await ok(db.from('profiles').upsert({
    id: user.id, first_name: firstName, last_name: lastName, phone, identity_number: `TEST-${firstName}`,
    setup_completed_at: new Date().toISOString(), can_create_organizations: email === OWNER,
  }, { onConflict: 'id' }));
}

export async function createOwner() {
  fs.mkdirSync(STATE, { recursive: true });
  const password = `Farm-${crypto.randomBytes(6).toString('hex')}`;
  const { error } = await auth.admin.createUser({ email: OWNER, password, email_confirm: true });
  if (error) throw error;
  await completeProfile(OWNER, 'גיל', 'אורן', '050-1110001');
  save({ password });
}

export async function farmId() {
  return (await ok(db.from('organizations').select('id').eq('name', FARM).order('created_at', { ascending: false }).limit(1)))[0]?.id;
}

export async function removeFarm() {
  const { cleanupTestOrgs } = await import('../../integration/cleanup-test-orgs.js');
  const rows = await ok(db.from('organizations').select('id').eq('name', FARM));
  const people = (await users()).filter((user) => [OWNER, OFFICE, INSTRUCTOR].includes(user.email));
  await cleanupTestOrgs({ orgIds: rows.map((row) => row.id), userIds: people.map((user) => user.id) });
  fs.rmSync(STATE, { recursive: true, force: true });
}

/** The last link that the local mailbox holds for this address. */
export async function mailedLink(email, pattern) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const found = await (await fetch(`http://127.0.0.1:54324/api/v1/search?limit=10&query=${encodeURIComponent(`to:${email}`)}`)).json();
    for (const message of found.messages || []) {
      const mail = await (await fetch(`http://127.0.0.1:54324/api/v1/message/${message.ID}`)).json();
      const link = [...(mail.HTML || '').matchAll(/href="([^"]+)"/g)].map((match) => match[1].replaceAll('&amp;', '&')).find((href) => pattern.test(href));
      if (link) return link;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No message for ${email}`);
}

/**
 * The children and their parents. They are the only part that is not done on the screen: a new client needs
 * an identity number, and the guide's browser types none. The numbers here are short and not real ones.
 */
export async function addFamilies() {
  const orgId = await farmId();
  const insert = async (table, row) => (await ok(db.from(table).insert({ org_id: orgId, ...row }).select('id')))[0].id;
  const families = [
    ['דנה', 'ברק', '052-1234501', 'mother', [['נועה', '2017-05-14']]],
    ['אורי', 'לוי', '052-1234502', 'father', [['איתי', '2015-09-02']]],
    ['ליאת', 'כהן', '052-1234503', 'mother', [['מאיה', '2014-01-20']]],
    ['משה', 'פרידמן', '052-1234504', 'father', [['יואב', '2016-03-03'], ['תמר', '2018-07-11']]],
  ];
  let number = 10001;
  for (const [first, last, phone, relationship, children] of families) {
    const guardian = await insert('guardians', { first_name: first, last_name: last, phone });
    for (const [name, born] of children) {
      const profile = await insert('client_profiles', { first_name: name, last_name: last, date_of_birth: born, identity_number: String(number) });
      number += 1;
      await insert('students', { client_profile_id: profile });
      await insert('client_guardians', { client_profile_id: profile, guardian_id: guardian, relationship, is_primary: true });
    }
  }
}
