import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChunkLoadError, loadPageFile, reloadForNewBuild } from './chunk-reload.js';

function createEnv(overrides = {}) {
  const saved = new Map();
  const env = {
    reloads: 0,
    build: () => 'index-a.js',
    hasUnsavedChanges: () => false,
    isOnline: () => true,
    storage: () => ({ getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }),
    reload() { env.reloads += 1; },
    ...overrides,
  };
  return env;
}
const missingFile = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

describe('a page file that is missing after a deploy', () => {
  it('reloads the tab once, and the second failure of the same build is an error', async () => {
    const env = createEnv();
    let settled = false;
    loadPageFile(missingFile, env).then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    assert.equal(env.reloads, 1);
    assert.equal(settled, false, 'the page keeps its loading state while the tab reloads');

    await assert.rejects(loadPageFile(missingFile, env), ChunkLoadError);
    assert.equal(env.reloads, 1);
  });

  it('reloads again for a later build', () => {
    let build = 'index-a.js';
    const env = createEnv({ build: () => build });
    assert.equal(reloadForNewBuild(env), true);
    build = 'index-b.js';
    assert.equal(reloadForNewBuild(env), true);
    assert.equal(env.reloads, 2);
  });

  it('never reloads over unsaved typing, offline, or when the mark cannot be saved', async () => {
    const blocked = [
      createEnv({ hasUnsavedChanges: () => true }),
      createEnv({ isOnline: () => false }),
      createEnv({ storage: () => { throw new Error('blocked'); } }),
      createEnv({ storage: () => ({ getItem: () => null, setItem: () => {} }) }),
    ];
    for (const env of blocked) {
      await assert.rejects(loadPageFile(missingFile, env), ChunkLoadError);
      assert.equal(env.reloads, 0);
    }
  });

  it('returns the module when the file loads', async () => {
    const page = { default: () => null };
    assert.equal(await loadPageFile(async () => page, createEnv()), page);
  });
});
