import { it } from 'node:test';
import assert from 'node:assert/strict';
import { checkServiceKey } from './service-key.js';

it('accepts only the configured key, and nothing when no key is configured', () => {
  const env = { BACKUP_SERVICE_KEY: 'the-key' };
  assert.equal(checkServiceKey({ headers: { 'X-Backup-Service-Key': 'the-key' } }, env), 'ok');
  assert.equal(checkServiceKey({ headers: { 'x-backup-service-key': 'the-kez' } }, env), 'unauthorized');
  assert.equal(checkServiceKey({ headers: {} }, env), 'unauthorized');
  assert.equal(checkServiceKey({ headers: { 'x-backup-service-key': '' } }, {}), 'not_configured');
});
