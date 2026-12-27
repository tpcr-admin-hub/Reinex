import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { EXPECTED_MIGRATIONS } from './schema-version.js';

it('EXPECTED_MIGRATIONS names every file of database/migrations/', () => {
  const files = readdirSync(new URL('../../database/migrations/', import.meta.url))
    .filter((name) => name.endsWith('.sql')).map((name) => name.slice(0, -'.sql'.length)).sort();
  assert.deepEqual([...EXPECTED_MIGRATIONS], files);
});
