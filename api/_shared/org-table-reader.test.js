/* eslint-env node */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numberedRows, pagedTablesClient } from '../../tests/support/paged-tables-client.js';
import { readAllOrgRows } from './org-table-reader.js';

const ORG = 'org-a';

test('a table of 2,500 rows is read in full, once each, and only the org\'s rows', async () => {
  const client = pagedTablesClient({ lesson_instances: [...numberedRows(2500, ORG), { id: 'x', org_id: 'org-b' }] });
  const rows = await readAllOrgRows(client, 'lesson_instances', ORG);
  assert.equal(rows.length, 2500);
  assert.equal(new Set(rows.map((row) => row.id)).size, 2500);
});

test('exact pages, an empty table and a server limit under 1000 are read in full too', async () => {
  for (const [count, maxRows] of [[2000, 1000], [0, 1000], [250, 100]]) {
    const client = pagedTablesClient({ students: numberedRows(count, ORG) }, { maxRows });
    assert.equal((await readAllOrgRows(client, 'students', ORG)).length, count);
  }
});

test('instructor_profiles is paged by its own key, employee_id', async () => {
  const client = pagedTablesClient({ instructor_profiles: numberedRows(1200, ORG, 'employee_id') });
  assert.equal((await readAllOrgRows(client, 'instructor_profiles', ORG)).length, 1200);
});

test('fewer rows than the table counts is an error, and so is a failed read', async () => {
  const short = pagedTablesClient({ students: numberedRows(10, ORG) }, { countOf: (_table, count) => count + 1 });
  await assert.rejects(readAllOrgRows(short, 'students', ORG), /students: 10 of 11 rows/);
  const broken = pagedTablesClient({ students: [] }, { failing: ['students'] });
  await assert.rejects(readAllOrgRows(broken, 'students', ORG), /students is broken/);
});
