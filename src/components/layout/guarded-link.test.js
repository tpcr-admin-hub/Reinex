import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { guardedLinkClick } from './guarded-link.js';
import { clearUnsavedChanges, setUnsavedChanges } from '../../lib/unsaved-changes.js';

function click(keys = {}) {
  const asked = [];
  const event = { ...keys, stopped: false, preventDefault() { event.stopped = true; } };
  guardedLinkClick('go', (action) => asked.push(action))(event);
  return { stopped: event.stopped, asked };
}

describe('a menu link', () => {
  afterEach(clearUnsavedChanges);

  it('works as a link when nothing is unsaved', () => {
    assert.deepEqual(click(), { stopped: false, asked: [] });
  });

  it('asks before it drops unsaved typing', () => {
    setUnsavedChanges('form', true);
    assert.deepEqual(click(), { stopped: true, asked: ['go'] });
  });

  it('opens a new tab without asking', () => {
    setUnsavedChanges('form', true);
    assert.deepEqual(click({ ctrlKey: true }), { stopped: false, asked: [] });
  });
});
