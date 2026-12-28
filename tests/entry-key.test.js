import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEntryKey } from '../src/lib/entry-key.js';

function counter() {
  let n = 0;
  return () => `key-${(n += 1)}`;
}

describe('the key of a money form', () => {
  it('stays the same while the same content is sent again', () => {
    const entry = createEntryKey(counter());
    const first = entry.keyFor({ amount: 500, notes: null });
    assert.equal(entry.keyFor({ amount: 500, notes: null }), first);
  });

  it('changes when the content changes, so a corrected amount is a new row', () => {
    const entry = createEntryKey(counter());
    const first = entry.keyFor({ amount: 500 });
    assert.notEqual(entry.keyFor({ amount: 600 }), first);
  });

  it('changes after a save, so a second identical bonus can be added on purpose', () => {
    const entry = createEntryKey(counter());
    const first = entry.keyFor({ amount: 500 });
    entry.saved();
    assert.notEqual(entry.keyFor({ amount: 500 }), first);
  });
});
