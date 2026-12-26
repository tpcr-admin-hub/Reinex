/* eslint-env node */
/**
 * The office saves, the answer is lost on the way, and the same form is sent again: the farm has one
 * record, not two. A request that differs is another record.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import clients from '../../api/client-profiles/index.js';
import guardians from '../../api/guardians/index.js';
import breakTemplates from '../../api/instructor-break-templates/index.js';
import breaks from '../../api/instructor-breaks/index.js';
import services from '../../api/services/index.js';
import waitingList from '../../api/waiting-list/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedMember, seedOrg } from './students-fixture.js';

let org;
let office;
let ids;
after(() => cleanupTestOrgs(cleanup));
before(async () => {
  org = await seedOrg('sent-twice');
  office = await seedMember(org, 'office', 'sent-twice-office');
  const one = async (table, row) => (await insertRows(table, [{ org_id: org.orgId, ...row }]))[0].id;
  ids = {
    employee: await one('Employees', { first_name: 'מדריכה', last_name: 'לוי', employee_id: 'tw-1' }),
    service: await one('Services', { name: 'רכיבה טיפולית', duration_minutes: 45 }),
    client: await one('client_profiles', { first_name: 'דנה', last_name: 'לוי', phone: '0500000000' }),
  };
});

describe('the same request again answers with the saved record', () => {
  const cases = {
    waiting_list_entries: [waitingList, () => ({ client_profile_id: ids.client, desired_service_id: ids.service, preferred_days: [0, 1], preferred_times: [{ day: 0, ranges: [{ start: '08:00', end: '12:00' }] }] }), { preferred_times: [{ day: 0, ranges: [{ start: '09:00', end: '12:00' }] }] }],
    instructor_breaks: [breaks, () => ({ instructor_employee_id: ids.employee, datetime_start: '2027-01-05T10:00:00Z', duration_minutes: 30 }), { duration_minutes: 45 }],
    instructor_break_templates: [breakTemplates, () => ({ instructor_employee_id: ids.employee, day_of_week: 'sunday', time_of_day: '12:00', duration_minutes: 30, valid_from: '2026-01-01' }), { day_of_week: 'monday' }],
    guardians: [guardians, () => ({ first_name: 'רות', last_name: 'לוי', phone: '050-0000001' }), { first_name: 'אבי' }],
  };
  for (const [table, [handler, body, other]] of Object.entries(cases)) {
    it(table, async () => {
      const send = (extra = {}) => call(handler, office, 'POST', { body: { ...body(), ...extra } });
      const idOf = (answer) => (answer.body.guardian || answer.body).id;
      const first = await send();
      const again = await send();
      assert.deepEqual([first.status < 300, again.status], [true, 200], explain(first) + explain(again));
      assert.equal(idOf(again), idOf(first));
      const different = await send(other);
      assert.ok(different.status < 300, explain(different));
      assert.equal((await rowsOf(table, org.orgId)).length, 2);
    });
  }
});

it('a client without an identity number is not added twice', async () => {
  const send = (body) => call(clients, office, 'POST', { body: { first_name: 'נועם', last_name: 'כהן', phone: '0500000002', ...body } });
  assert.equal((await send()).status, 201);
  const again = await send();
  assert.deepEqual([again.status, again.body.message], [409, 'client_already_exists'], explain(again));
  assert.equal((await send({ first_name: 'מאיה' })).status, 201, 'a sister with the same phone');
  assert.equal((await send({ identity_number: '10010' })).status, 201, 'someone else of the same name');
});

it('an active service has its own name, and a disabled one frees it', async () => {
  const send = (method, body) => call(services, org, method, { body: { duration_minutes: 30, ...body } });
  const taken = await send('POST', { name: ' רכיבה  טיפולית ' });
  assert.deepEqual([taken.status, taken.body.message], [409, 'service_name_taken'], explain(taken));
  const created = await send('POST', { name: 'טיפול בעזרת סוסים' });
  assert.equal(created.status, 201, explain(created));
  const renamed = await send('PUT', { id: created.body.id, name: 'רכיבה טיפולית' });
  assert.deepEqual([renamed.status, renamed.body.message], [409, 'service_name_taken'], explain(renamed));
  const kept = await send('PUT', { id: created.body.id, name: 'טיפול בעזרת סוסים', duration_minutes: 40 });
  assert.equal(kept.status, 200, explain(kept));
  assert.equal((await send('PUT', { id: created.body.id, is_active: false })).status, 200);
  assert.equal((await send('POST', { name: 'טיפול בעזרת סוסים' })).status, 201);
  const enabled = await send('PUT', { id: created.body.id, is_active: true });
  assert.deepEqual([enabled.status, enabled.body.message], [409, 'service_name_taken'], explain(enabled));
  assert.equal((await send('PUT', { id: created.body.id, is_active: true, name: 'רכיבה מערבית' })).status, 200);
});
