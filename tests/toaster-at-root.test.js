import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the toast container is mounted once, at the app root, so every page shows messages', () => {
  const files = execFileSync('git', ['grep', '-l', '<Toaster', '--', 'src'], { cwd: ROOT, encoding: 'utf8' });
  assert.deepEqual(files.trim().split(/\r?\n/), ['src/main.jsx']);
});
