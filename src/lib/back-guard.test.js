import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBackGuard } from './back-guard.js';
import { clearUnsavedChanges, setUnsavedChanges } from './unsaved-changes.js';

/** A window whose history moves at once and tells the listeners, like the browser's back button. */
function fakeWindow(index) {
  const target = new EventTarget();
  target.history = {
    state: { idx: index },
    go(move) {
      target.history.state = { idx: target.history.state.idx + move };
      target.dispatchEvent(new Event('popstate', { cancelable: true }));
    },
  };
  return target;
}

describe('the back button while a form holds unsaved typing', () => {
  afterEach(clearUnsavedChanges);

  function setup() {
    const target = fakeWindow(3);
    const seen = { router: [], leave: null };
    const guard = createBackGuard(target);
    guard.onAsk((leave) => { seen.leave = leave; });
    target.addEventListener('popstate', () => seen.router.push(target.history.state.idx));
    return { target, seen, guard };
  }

  it('goes back as usual when nothing is unsaved', () => {
    const { target, seen } = setup();
    target.history.go(-1);
    assert.deepEqual(seen.router, [2]);
    assert.equal(seen.leave, null);
  });

  it('stays on the page and asks, and goes back only after the answer', () => {
    const { target, seen } = setup();
    setUnsavedChanges('report', true);
    target.history.go(-1);
    assert.equal(target.history.state.idx, 3);
    assert.deepEqual(seen.router, [], 'the router did not replace the page');
    seen.leave();
    assert.deepEqual(seen.router, [2]);
  });

  it('asks again at the next back, and measures from the page the user is on', () => {
    const { target, seen, guard } = setup();
    target.history.state = { idx: 5 };
    guard.noteEntry();
    setUnsavedChanges('report', true);
    target.history.go(-1);
    seen.leave = null;
    target.history.go(-1);
    assert.equal(target.history.state.idx, 5);
    assert.equal(typeof seen.leave, 'function');
  });
});
