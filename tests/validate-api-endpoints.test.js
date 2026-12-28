import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('every API endpoint passes scripts/validate-api-endpoints.js', () => {
  const run = spawnSync(process.execPath, ['scripts/validate-api-endpoints.js'], { cwd: ROOT, encoding: 'utf8' });
  const errors = run.stdout.split('ERRORS')[1]?.split('WARNINGS')[0] ?? run.stderr;
  assert.equal(run.status, 0, errors);
});
