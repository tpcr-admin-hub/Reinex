/* eslint-env node */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXPORT_TABLES } from './backup-utils.js';
import { SELF_REFERENCE_COLUMNS, USER_REFERENCE_COLUMNS } from './backup-restore.js';

// The restore itself is proven on a real database: tests/integration/backup-restore.test.js.

const SETUP_SQL = readFileSync(new URL('../../database/setup-sql.js', import.meta.url), 'utf8');

/** Every foreign key of the exported tables to `target`, as sorted 'table.column' strings. */
function columnsReferencing(target) {
  const owners = [...SETUP_SQL.matchAll(/(?:CREATE TABLE IF NOT EXISTS|ALTER TABLE(?: IF EXISTS)?(?: ONLY)?) public\.("[^"]+"|\w+)/g)];
  const found = new Set();
  for (const match of SETUP_SQL.matchAll(/(?:FOREIGN KEY \("?(\w+)"?\)\s*|^\s*(?:ADD COLUMN IF NOT EXISTS )?"?(\w+)"? uuid[^,\n]*?)REFERENCES ([\w."]+)\s*\(/gm)) {
    const table = owners.filter((owner) => owner.index < match.index).at(-1)[1].replace(/"/g, '');
    const to = match[3].replace(/"/g, '');
    if (EXPORT_TABLES.includes(table) && to === (target === 'self' ? `public.${table}` : target)) {
      found.add(`${table}.${match[1] ?? match[2]}`);
    }
  }
  return [...found].sort();
}

const listed = (columns) => Object.entries(columns).flatMap(([table, names]) => names.map((name) => `${table}.${name}`)).sort();

test('the restore knows every column that references a user, whom a backup does not hold', () => {
  assert.deepEqual(listed(USER_REFERENCE_COLUMNS), columnsReferencing('auth.users'));
});

test('the restore knows every column that references its own table', () => {
  assert.deepEqual(listed(SELF_REFERENCE_COLUMNS), columnsReferencing('self'));
});
