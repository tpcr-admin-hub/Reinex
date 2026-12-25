import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetTabOrg, getActiveOrgId, isOtherOrgChosen, setActiveOrgId, watchOtherTabsOrg } from './active-org.js';

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let saved;

beforeEach(() => {
  saved = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    },
  });
  forgetTabOrg();
});

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'localStorage', original);
  else delete globalThis.localStorage;
});

describe('the org of a tab', () => {
  it('starts from the saved org', () => {
    saved.set('active_org_id', 'org-a');
    assert.equal(getActiveOrgId(), 'org-a');
  });

  it('stays the org on screen after another tab switches', () => {
    setActiveOrgId('org-a');
    saved.set('active_org_id', 'org-b');
    assert.equal(getActiveOrgId(), 'org-a');
    assert.equal(isOtherOrgChosen(), true);
  });

  it('tells the tab when another tab switches, and when it switches back', () => {
    const listeners = new Set();
    globalThis.addEventListener = (type, listener) => { if (type === 'storage') listeners.add(listener); };
    globalThis.removeEventListener = (_type, listener) => listeners.delete(listener);
    try {
      setActiveOrgId('org-a');
      const seen = [];
      const stop = watchOtherTabsOrg((other) => seen.push(other));
      const fire = (key) => listeners.forEach((listener) => listener({ key }));
      saved.set('active_org_id', 'org-b');
      fire('active_org_id');
      saved.set('active_org_id', 'org-a');
      fire('active_org_id');
      fire('another_key');
      assert.deepEqual(seen, [true, false]);
      stop();
      assert.equal(listeners.size, 0);
    } finally {
      delete globalThis.addEventListener;
      delete globalThis.removeEventListener;
    }
  });
});
