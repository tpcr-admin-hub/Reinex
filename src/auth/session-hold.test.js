import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { nextSessionStep } from './session-hold.js';

const userA = { user: { id: 'a' } };
const userB = { user: { id: 'b' } };
const step = (values) => nextSessionStep({
  current: userA, next: null, held: false, signingOut: false, hasUnsavedChanges: false, ...values,
});

describe('nextSessionStep', () => {
  it('keeps the screen when the session ends over unsaved typing', () => {
    assert.equal(step({ hasUnsavedChanges: true }), 'hold');
  });

  it('goes to login when nothing is unsaved, or the user chose to sign out', () => {
    assert.equal(step({}), 'apply');
    assert.equal(step({ hasUnsavedChanges: true, signingOut: true }), 'apply');
  });

  it('gives a held screen back only to the same user', () => {
    assert.equal(step({ held: true, next: userA }), 'apply');
    assert.equal(step({ held: true, next: userB }), 'hold');
  });

  it('applies a sign-in when nothing is held', () => {
    assert.equal(step({ current: null, next: userB }), 'apply');
    assert.equal(step({ next: userB }), 'apply');
  });
});
