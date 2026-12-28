/**
 * The Functions host loads the only export of a function's file. A file with a second export has no
 * entry point: the host skips the function and its route answers 404.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const API = new URL('../api/', import.meta.url);

test('every function file has one export, the default one', () => {
  const wrong = [];
  for (const entry of readdirSync(API, { withFileTypes: true })) {
    const config = new URL(`${entry.name}/function.json`, API);
    if (!entry.isDirectory() || !existsSync(config)) continue;
    const { scriptFile = 'index.js' } = JSON.parse(readFileSync(config, 'utf8'));
    const source = readFileSync(new URL(`${entry.name}/${scriptFile}`, API), 'utf8');
    const exports = source.match(/^export\b.*/gm) || [];
    const isDefault = /^export (default\b|\{ default \})/.test(exports[0] || '');
    if (exports.length !== 1 || !isDefault) wrong.push(`${entry.name}: ${exports.join(' ; ') || 'no export'}`);
  }
  assert.deepEqual(wrong, []);
});
