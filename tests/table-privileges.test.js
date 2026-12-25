import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SETUP_SQL_SCRIPT } from '../database/setup-sql.js';
import { FUNCTION_EXECUTE_GRANTS } from '../database/function-privileges.js';
import {
  BROWSER_TABLE_GRANTS,
  DEFAULT_PRIVILEGE_STATEMENTS,
  checkBrowserAccess,
} from '../database/table-privileges.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir) {
  return fs.readdirSync(path.join(repoRoot, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|jsx|mjs)$/.test(entry.name) && !/\.test\.js$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !file.includes('node_modules'))
    .map((file) => ({ file: path.relative(repoRoot, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf8') }));
}

const browserFunctions = FUNCTION_EXECUTE_GRANTS
  .filter((entry) => entry.grants.includes('authenticated'))
  .map((entry) => entry.signature.slice('public.'.length, entry.signature.indexOf('(')));

test('the snapshot opens nothing to the browser roles beyond the lists', () => {
  assert.deepEqual(checkBrowserAccess(SETUP_SQL_SCRIPT, { functionGrants: FUNCTION_EXECUTE_GRANTS }), { grants: [], policies: [], structure: [] });
});

test('the browser code reads only the listed tables and calls only the listed functions', () => {
  const tables = new Set();
  const functions = new Set();
  for (const { text } of sources('src')) {
    for (const [, name] of text.matchAll(/(?<!\b(?:Array|Object|Buffer|Uint8Array))\s*\.from\(\s*['"]([^'"]+)['"]/g)) tables.add(name);
    for (const [, name] of text.matchAll(/\.rpc\(\s*['"]([^'"]+)['"]/g)) functions.add(name);
  }
  assert.deepEqual([...tables].sort(), BROWSER_TABLE_GRANTS.map((grant) => grant.table).sort());
  assert.deepEqual([...functions].sort(), browserFunctions.sort());
});

test('the browser code writes to no table directly', () => {
  const writers = sources('src').filter(({ text }) => /\.from\(\s*['"][^'"]+['"]\s*\)\s*\.(insert|update|upsert|delete)\(/.test(text));
  assert.deepEqual(writers.map(({ file }) => file), []);
});

test('the API creates its database clients in the shared factories only, with the service key', () => {
  const creators = sources('api').filter(({ text }) => /\bcreateClient\(/.test(text)).map(({ file }) => file);
  assert.deepEqual(creators.sort(), [
    'api/_shared/org-bff.js',
    'api/_shared/supabase-admin.js',
    // Files of an organisation's own storage, with that project's service key.
    'api/cross-platform/storage-drivers/supabase-adapter.js',
  ]);
  for (const { file, text } of sources('api')) {
    assert.doesNotMatch(text, /createClient\([^)]*anon/i, file);
  }
});

// ------------------------------------------------------------------ the checker, on fixtures

const base = `${DEFAULT_PRIVILEGE_STATEMENTS.join('\n')}\nCREATE TABLE IF NOT EXISTS public.a (id uuid);\n`;
const section = '-- Browser role access\n';
const count = (sql) => Object.fromEntries(Object.entries(checkBrowserAccess(sql)).map(([key, list]) => [key, list.length]));

test('checker: a closed snapshot passes', () => {
  assert.deepEqual(count(base + section), { grants: 0, policies: 0, structure: 0 });
});

test('checker: a grant to a browser role or to PUBLIC fails, whatever its form; one to the service role passes', () => {
  for (const grant of [
    'GRANT ALL ON TABLE public.a TO app_user;',
    'GRANT SELECT\n  ON public.a TO service_role, authenticated;',
    'GRANT SELECT ON public.a TO PUBLIC;',
    'GRANT app_user TO anon;',
    'GRANT EXECUTE ON FUNCTION public.f() TO "authenticated";',
    'GRANT UPDATE ON TABLE public.profiles TO authenticated;',
  ]) {
    assert.equal(count(`${base}${grant}\n${section}`).grants, 1, grant);
  }
  assert.equal(count(`${base}GRANT ALL ON public.a TO service_role;\n${section}`).grants, 0);
});

test('checker: a policy that is not listed fails, also inside a generated statement', () => {
  assert.equal(count(`${base}CREATE POLICY "x" ON public.a FOR SELECT USING (true);\n${section}`).policies, 1);
  assert.equal(count(`${base}EXECUTE format('CREATE POLICY %I ON public.%I USING (true)', p, t);\n${section}`).policies, 1);
});

test('checker: missing default privileges, a missing section, or an object created after it fails', () => {
  assert.equal(count(`CREATE TABLE public.a (id uuid);\n${section}`).structure, DEFAULT_PRIVILEGE_STATEMENTS.length);
  assert.equal(count(base).structure, 1);
  assert.equal(count(`${base}${section}CREATE OR REPLACE VIEW public.v AS SELECT 1;\n`).structure, 1);
});
