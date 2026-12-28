/* eslint-env node */
/**
 * The two exports that cover a whole org, with more rows than one request returns (1000):
 *
 *   - students-maintenance-export: every student is in the file, and a failed read gives an error,
 *     never a file with empty columns.
 *   - storage-bulk-download: every file is in the ZIP under its own name, and a sealed client's files are not.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { after, before, it } from 'node:test';

import maintenanceExport from '../../api/students-maintenance-export/index.js';
import bulkDownload from '../../api/storage-bulk-download/index.js';
import { startLocalS3Server } from '../support/local-s3-server.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { admin, call, cleanup, explain, insertRows, seedOrg, startProxy } from './students-fixture.js';

const MANY = 1005;

let org;
let students;

async function insertMany(table, rows) {
  const inserted = [];
  for (let from = 0; from < rows.length; from += 500) inserted.push(...await insertRows(table, rows.slice(from, from + 500)));
  return inserted;
}

/** The entry names in a ZIP's central directory. */
function zipNames(zip) {
  const names = [];
  let at = zip.readUInt32LE(zip.length - 22 + 16);
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const [name, extra, comment] = [28, 30, 32].map((offset) => zip.readUInt16LE(at + offset));
    names.push(zip.subarray(at + 46, at + 46 + name).toString('utf8'));
    at += 46 + name + extra + comment;
  }
  return names;
}

after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('whole-org-exports');
  const profiles = await insertMany('client_profiles', Array.from({ length: MANY }, (_, i) => ({
    org_id: org.orgId, first_name: `תלמיד ${i}`, last_name: 'ייצוא', phone: '0500000011',
  })));
  students = await insertMany('students', profiles.map((profile) => ({ org_id: org.orgId, client_profile_id: profile.id })));
  const [guardian] = await insertRows('guardians', [{ org_id: org.orgId, first_name: 'הורה', last_name: 'ייצוא', phone: '0500000012' }]);
  await insertMany('client_guardians', profiles.map((profile) => ({
    org_id: org.orgId, client_profile_id: profile.id, guardian_id: guardian.id, relationship: 'mother', is_primary: true,
  })));
});

it('the students file holds every student with the contact, or is not given', async () => {
  const answer = await call(maintenanceExport, org, 'GET');
  assert.equal(answer.status, 200, explain(answer));
  const lines = answer.body.toString('utf8').trim().split('\r\n').slice(1);
  assert.equal(lines.length, MANY);
  assert.equal(lines.filter((line) => line.includes('הורה ייצוא')).length, MANY);

  for (const table of ['client_guardians', 'lesson_template_participants', 'Services', 'Settings']) {
    const proxy = await startProxy((method, path) => method === 'GET' && path.startsWith(`/rest/v1/${table}?`));
    try {
      const failed = await call(maintenanceExport, org, 'GET', { supabaseUrl: proxy.url });
      assert.equal(failed.status, 500, `${table}: ${failed.status}`);
    } finally {
      await proxy.close();
    }
  }
});

it('the ZIP holds every file once, without the files of a sealed client', async () => {
  const storage = await startLocalS3Server();
  try {
    const path = `managed/${org.orgId}/students/a.pdf`;
    storage.files.set(path, Buffer.from('x'));
    const file = (student, originalName) => ({
      org_id: org.orgId, entity_type: 'student', entity_id: student.id, name: 'אישור', original_name: originalName, path, storage_provider: 'managed',
    });
    const [sealed, open] = students;
    await insertMany('Documents', [
      ...Array.from({ length: MANY }, () => file(open, 'same.pdf')), file(open, '../../outside.pdf'), file(sealed, 'sealed.pdf'),
    ]);
    const { error } = await admin.from('students').update({ privacy_status: 'anonymized' }).eq('id', sealed.id);
    assert.equal(error, null);
    await admin.from('organizations').update({ storage_profile: { mode: 'managed' } }).eq('id', org.orgId);

    const answer = await call(bulkDownload, org, 'POST', { body: {}, env: storage.env });
    assert.equal(answer.status, 200, explain(answer));
    const names = zipNames(answer.body);
    assert.equal(names.length, MANY + 1);
    assert.equal(new Set(names).size, MANY + 1, 'two files with one name are both kept');
    assert.ok(names.every((name) => name.split('/').length === 2 && name.startsWith('תלמיד 1 ייצוא/')), 'one folder for the student, and no way out of it');
    assert.ok(!names.some((name) => name.includes('sealed')));
  } finally {
    await storage.close();
  }
});
