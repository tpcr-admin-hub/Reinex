#!/usr/bin/env node
/**
 * run-tests.js
 *
 * Runs a test suite with `node --test`; the "Tests" CI workflow and people run the same lists.
 *
 *   node scripts/run-tests.js unit         every tracked *.test.js outside tests/integration/
 *                                          (api/, src/, scripts/, tests/); no database needed.
 *   node scripts/run-tests.js integration  the integration tests that need only a local Supabase
 *                                          stack (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *                                          SUPABASE_ANON_KEY), one file at a time.
 *
 * A new test file joins its suite by itself once git tracks it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import process from 'node:process';

// Everything else in tests/integration/ runs. A file is named here only when it needs more than the database.
export const INTEGRATION_EXCEPTIONS = {
  'tests/integration/e2e-smoke.test.js': 'needs a running Functions host',
  'tests/integration/migrate.test.js': 'npm run test:migrations',
  'tests/integration/migrations-upgrade.test.js': 'npm run test:migrations',
};

function trackedFiles(...patterns) {
  const output = execFileSync('git', ['ls-files', '--', ...patterns], { encoding: 'utf8' });
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

export function unitFiles() {
  return trackedFiles('api/**/*.test.js', 'src/**/*.test.js', 'scripts/**/*.test.js', 'tests/*.test.js')
    .filter((file) => !file.startsWith('tests/integration/'));
}

export function integrationFiles() {
  return trackedFiles('tests/integration/*.test.js').filter((file) => !Object.hasOwn(INTEGRATION_EXCEPTIONS, file));
}

const suite = process.argv[2];
let args;
if (suite === 'unit') {
  args = ['--test', ...unitFiles()];
} else if (suite === 'integration') {
  args = ['--test', '--test-concurrency=1', ...integrationFiles()];
} else {
  console.error('Usage: node scripts/run-tests.js <unit|integration>');
  process.exit(2);
}

const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
