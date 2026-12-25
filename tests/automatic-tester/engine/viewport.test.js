import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_VIEWPORT, scriptViewport, viewportIssue } from './viewport.js';

test('a scenario runs in the desktop window unless it names another', () => {
  assert.deepEqual(scriptViewport({ config: {} }), DEFAULT_VIEWPORT);
  assert.deepEqual(scriptViewport({}), DEFAULT_VIEWPORT);
  assert.deepEqual(scriptViewport({ config: { viewport: { width: 375, height: 812 } } }), { width: 375, height: 812 });
});

test('a viewport without two usable sizes is an issue', () => {
  assert.equal(viewportIssue({}), null);
  assert.equal(viewportIssue({ config: { viewport: { width: 375, height: 812 } } }), null);
  for (const viewport of [{ width: 375 }, { width: '375', height: 812 }, { width: 0, height: 0 }]) {
    assert.match(viewportIssue({ config: { viewport } }), /config\.viewport/);
  }
});
