import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ENV_CONTRACT, findSettingProblems } from './env-contract.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VITE_BUILT_IN = new Set(['BASE_URL', 'DEV', 'MODE', 'PROD', 'SSR']);

function sourceFiles(directory) {
  return readdirSync(path.join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(file);
    return /\.jsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [file] : [];
  });
}

/** The names a file reads: env.NAME, const { NAME } = env, and the name lists given to the readers. */
export function settingsReadBy(source) {
  const names = [...source.matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)/g)].map((match) => match[1]);
  for (const match of source.matchAll(/\benv\??\.?\[\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) names.push(match[1]);
  for (const match of source.matchAll(/\{([^{}]*)\}\s*=\s*(?:process\.)?env\b/g)) {
    for (const name of match[1].matchAll(/^\s*([A-Z][A-Z0-9_]+)|,\s*([A-Z][A-Z0-9_]+)/gm)) names.push(name[1] ?? name[2]);
  }
  for (const match of source.matchAll(/(?:(?:pick|extractValue|readFirstNonEmpty)\([^[\]]*|ENV_KEYS\s*=\s*)\[([^\]]*)\]/g)) {
    for (const name of match[1].matchAll(/'([A-Z][A-Z0-9_]+)'/g)) names.push(name[1]);
  }
  return names.filter((name) => !VITE_BUILT_IN.has(name));
}

const complete = {
  SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 's', SUPABASE_ANON_KEY: 'a',
  APP_PUBLIC_APP_URL: 'https://app.example.test', APP_ALLOWED_PUBLIC_ORIGINS: 'https://app.example.test',
  BACKUP_SERVICE_KEY: 'k'.repeat(32), BACKUP_ENCRYPTION_KEY: 'a'.repeat(64),
  SYSTEM_R2_ENDPOINT: 'https://files.example.test', SYSTEM_R2_ACCESS_KEY: 'x', SYSTEM_R2_SECRET_KEY: 'x', SYSTEM_R2_BUCKET_NAME: 'x',
  SECURITY_ENCRYPTION_SECRET: 'x', STUDENT_PII_ENCRYPTION_KEY: 'b'.repeat(64),
  BREVO_API_KEY: 'x', BREVO_SENDER_EMAIL: 'x@example.test',
};

describe('the environment contract', () => {
  it('the scan finds every way the code reads a setting', () => {
    assert.deepEqual(settingsReadBy(`
      env.ONE_A; env?.ONE_B; process.env.ONE_C; import.meta.env?.ONE_D; env['ONE_E'];
      const { TWO_A, TWO_B } = env;
      pick(env, ['THREE_A', 'THREE_B']); const URL_ENV_KEYS = ['FOUR_A'];
    `).sort(), ['FOUR_A', 'ONE_A', 'ONE_B', 'ONE_C', 'ONE_D', 'ONE_E', 'THREE_A', 'THREE_B', 'TWO_A', 'TWO_B']);
  });

  it('lists every setting the code reads, and nothing the code no longer reads', () => {
    const read = new Map();
    for (const file of [...sourceFiles('api'), ...sourceFiles('src'), 'vite.config.js']) {
      if (file === 'api/_shared/env-contract.js') continue;
      for (const name of settingsReadBy(readFileSync(path.join(ROOT, file), 'utf8'))) read.set(name, file);
    }
    const listed = ENV_CONTRACT.flatMap((item) => [item.name, ...item.aliases]);
    assert.equal(new Set(listed).size, listed.length, 'a name appears once');
    assert.deepEqual([...read].filter(([name]) => !listed.includes(name)), [], 'read by code but not listed');
    assert.deepEqual(listed.filter((name) => !read.has(name)), [], 'listed but read by no code');
  });

  it('api/local.settings.example.json has every setting a local API can use, and only placeholders', () => {
    const { Values } = JSON.parse(readFileSync(path.join(ROOT, 'api/local.settings.example.json'), 'utf8'));
    const expected = ENV_CONTRACT.filter((item) => !['platform', 'build'].includes(item.need)).map((item) => item.name);
    assert.deepEqual(Object.keys(Values).filter((name) => name !== 'FUNCTIONS_WORKER_RUNTIME').sort(), expected.sort());
    for (const [name, value] of Object.entries(Values)) {
      assert.doesNotMatch(value, /^eyJ|^[0-9a-f]{64}$|^sb_|^xkeysib/i, name);
    }
  });

  it('names what is missing or malformed, and accepts an older name', () => {
    assert.deepEqual(findSettingProblems(complete), { missing: [], invalid: [] });
    const { SUPABASE_URL, ...rest } = complete;
    assert.deepEqual(findSettingProblems({ ...rest, APP_SUPABASE_URL: SUPABASE_URL }), { missing: [], invalid: [] });
    assert.deepEqual(
      findSettingProblems({ ...rest, APP_ALLOWED_PUBLIC_ORIGINS: ' ', BACKUP_ENCRYPTION_KEY: 'short', APP_PUBLIC_APP_URL: 'http://app.example.test' }),
      { missing: ['SUPABASE_URL', 'APP_ALLOWED_PUBLIC_ORIGINS'], invalid: ['APP_PUBLIC_APP_URL', 'BACKUP_ENCRYPTION_KEY'] },
    );
    assert.deepEqual(findSettingProblems(complete, 'recommended').missing, ['ORG_PURGE_CHALLENGE_SECRET']);
  });
});
