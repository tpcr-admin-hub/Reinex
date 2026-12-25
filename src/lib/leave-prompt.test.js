import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installLeavePrompt } from './leave-prompt.js';
import { clearUnsavedChanges, setUnsavedChanges } from './unsaved-changes.js';

const asks = (target) => !target.dispatchEvent(new Event('beforeunload', { cancelable: true }));

describe('the browser question before leaving', () => {
  afterEach(clearUnsavedChanges);

  it('appears only while a form holds unsaved typing', () => {
    const target = new EventTarget();
    installLeavePrompt(target);
    assert.equal(asks(target), false);
    setUnsavedChanges('form', true);
    assert.equal(asks(target), true);
    setUnsavedChanges('form', false);
    assert.equal(asks(target), false);
  });
});
