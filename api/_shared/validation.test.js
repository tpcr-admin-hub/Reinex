/* eslint-env node */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseJsonBodyWithLimit } from './validation.js';

const reqOf = (value) => ({ rawBody: JSON.stringify(value) });

describe('parseJsonBodyWithLimit', () => {
  it('parses a JSON body and returns an object', () => {
    assert.deepEqual(parseJsonBodyWithLimit(reqOf({ a: 1 })), { a: 1 });
    assert.deepEqual(parseJsonBodyWithLimit({ rawBody: 'not json' }), {});
  });

  it('observe mode never throws, even past the limit', () => {
    const big = reqOf({ a: 'x'.repeat(100) });
    assert.deepEqual(parseJsonBodyWithLimit(big, 10, { mode: 'observe' }), { a: 'x'.repeat(100) });
  });

  it('enforce mode throws a 413 past the limit and returns the body under it', () => {
    assert.deepEqual(parseJsonBodyWithLimit(reqOf({ a: 1 }), 1024, { mode: 'enforce' }), { a: 1 });
    assert.throws(
      () => parseJsonBodyWithLimit(reqOf({ a: 'x'.repeat(2048) }), 1024, { mode: 'enforce' }),
      (error) => error.status === 413 && error.message === 'payload_too_large',
    );
  });
});
