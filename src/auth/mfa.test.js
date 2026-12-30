import test from 'node:test';
import assert from 'node:assert/strict';
import { needsCode, startAuthenticator, verifyCode } from './mfa.js';

/** Supabase Auth with these factors; `codes` holds the right code of each. */
function clientWith(factors, codes = {}, failure = null) {
  const calls = [];
  const mfa = {
    listFactors: async () => ({ data: { totp: factors.filter((f) => f.status === 'verified'), all: factors }, error: null }),
    challengeAndVerify: async ({ factorId, code }) => {
      calls.push(`verify ${factorId}`);
      if (failure) return { error: failure };
      return { error: codes[factorId] === code ? null : { code: 'mfa_verification_failed' } };
    },
    unenroll: async ({ factorId }) => { calls.push(`unenroll ${factorId}`); return { error: null }; },
    enroll: async ({ friendlyName }) => { calls.push(`enroll ${friendlyName}`); return { data: { id: 'new', totp: { qr_code: 'q', secret: 's' } }, error: null }; },
  };
  return { calls, auth: { mfa } };
}
const factor = (id, status = 'verified') => ({ id, status, factor_type: 'totp', friendly_name: id });

test('a code from either connected app is accepted, and a wrong one is refused', async () => {
  const client = clientWith([factor('phone'), factor('backup')], { phone: '111111', backup: '222222' });
  await verifyCode(client, '222222');
  assert.deepEqual(client.calls, ['verify phone', 'verify backup']);
  await assert.rejects(verifyCode(client, '333333'), { code: 'mfa_verification_failed' });
});

test('a failure that is not a wrong code stops at once', async () => {
  const client = clientWith([factor('phone'), factor('backup')], {}, { code: 'over_request_rate_limit' });
  await assert.rejects(verifyCode(client, '111111'), { code: 'over_request_rate_limit' });
  assert.equal(client.calls.length, 1);
});

test('connecting an app drops only an unfinished connection, never a working one', async () => {
  const client = clientWith([factor('phone'), factor('left', 'unverified')]);
  assert.deepEqual(await startAuthenticator(client, 'Tablet'), { id: 'new', qrCode: 'q', secret: 's' });
  assert.deepEqual(client.calls, ['unenroll left', 'enroll Tablet']);
});

test('a code is owed only by a user with a connected app who did not enter one', async () => {
  const at = (currentLevel, factors) => {
    const client = clientWith(factors);
    client.auth.mfa.getAuthenticatorAssuranceLevel = async () => ({ data: { currentLevel }, error: null });
    return needsCode(client);
  };
  assert.equal(await at('aal1', [factor('phone')]), true);
  assert.equal(await at('aal2', [factor('phone')]), false);
  assert.equal(await at('aal1', []), false);
  assert.equal(await at('aal1', [factor('left', 'unverified')]), false);
});
