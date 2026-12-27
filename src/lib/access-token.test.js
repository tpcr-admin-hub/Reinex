import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { usableSessionToken } from './access-token.js';

const NOW = Date.parse('2026-12-25T08:00:00Z');
const session = (secondsLeft) => ({ access_token: 'token-a', expires_at: NOW / 1000 + secondsLeft });

describe('usableSessionToken', () => {
  it('uses the held token while it is valid', () => {
    assert.equal(usableSessionToken(session(1800), NOW), 'token-a');
  });

  it('refuses an expired or almost expired token, so the request refreshes it first', () => {
    assert.equal(usableSessionToken(session(-5), NOW), '');
    assert.equal(usableSessionToken(session(30), NOW), '');
  });

  it('refuses a token with no known end, and a missing session', () => {
    assert.equal(usableSessionToken({ access_token: 'token-a' }, NOW), '');
    assert.equal(usableSessionToken(null, NOW), '');
  });
});
