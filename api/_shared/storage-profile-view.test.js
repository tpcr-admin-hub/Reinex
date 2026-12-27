import assert from 'node:assert/strict';
import test from 'node:test';

import { restoreMaskedKeys, STORED_SECRET_MASK, toPublicStorageProfile } from './storage-profile-view.js';

const byos = { provider: 's3', endpoint: 'https://s3.example.com', region: 'eu', bucket: 'files', access_key_id: 'key-id', secret_access_key: 'secret-key' };
const stored = { mode: 'byos', byos };
const masked = { mode: 'byos', byos: { ...byos, access_key_id: STORED_SECRET_MASK, secret_access_key: STORED_SECRET_MASK } };

test('the browser gets the settings with the keys masked, stored open or encrypted', () => {
  for (const profile of [stored, { mode: 'byos', byos: { ...byos, access_key_id: undefined, secret_access_key: undefined, _credentials: 'cipher', _encrypted: true } }]) {
    const view = toPublicStorageProfile(profile);
    assert.doesNotMatch(JSON.stringify(view), /key-id|secret-key|cipher/);
    assert.equal(view.byos.secret_access_key, STORED_SECRET_MASK);
    assert.equal(view.byos.bucket, 'files');
  }
  assert.equal(toPublicStorageProfile(null), null);
});

test('the mask sent back keeps the stored keys, for the same storage only', () => {
  assert.deepEqual(restoreMaskedKeys(masked, stored).byos, byos);
  assert.equal(restoreMaskedKeys({ ...masked, byos: { ...masked.byos, secret_access_key: 'new' } }, stored).byos.secret_access_key, 'new');
  for (const change of [{ endpoint: 'https://other.example.com' }, { bucket: 'other' }, { provider: 'r2' }]) {
    assert.equal(restoreMaskedKeys({ ...masked, byos: { ...masked.byos, ...change } }, stored), null);
  }
  assert.equal(restoreMaskedKeys(masked, null), null);
});
