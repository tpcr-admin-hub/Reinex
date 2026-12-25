import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { nextOptionIndex } from './listbox-keys.js';

describe('nextOptionIndex', () => {
  it('moves down and up, and wraps at both ends', () => {
    assert.equal(nextOptionIndex({ key: 'ArrowDown', index: -1, count: 3 }), 0);
    assert.equal(nextOptionIndex({ key: 'ArrowDown', index: 2, count: 3 }), 0);
    assert.equal(nextOptionIndex({ key: 'ArrowUp', index: 0, count: 3 }), 2);
    assert.equal(nextOptionIndex({ key: 'ArrowUp', index: -1, count: 3 }), 2);
  });

  it('starts from the current value when there is one', () => {
    assert.equal(nextOptionIndex({ key: 'ArrowDown', index: -1, count: 96, startIndex: 36 }), 36);
    assert.equal(nextOptionIndex({ key: 'ArrowDown', index: 36, count: 96, startIndex: 36 }), 37);
  });

  it('marks nothing in an empty list', () => {
    assert.equal(nextOptionIndex({ key: 'ArrowDown', index: -1, count: 0 }), -1);
  });
});
