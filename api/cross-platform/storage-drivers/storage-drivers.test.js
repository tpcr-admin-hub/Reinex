import assert from 'node:assert/strict';
import test from 'node:test';

import { isPublicAddress, isPublicHttpsUrl, publicOnlyLookup } from '../storage-config/public-host.js';
import { getStorageDriver } from './index.js';

const ENV = { SYSTEM_R2_ENDPOINT: 'https://r2.example.com', SYSTEM_R2_ACCESS_KEY: 'id', SYSTEM_R2_SECRET_KEY: 'secret', SYSTEM_R2_BUCKET_NAME: 'files' };

test('every file address is signed and expires, for a preview and for a download', async () => {
  // A public domain in the environment changes nothing.
  const driver = getStorageDriver('managed', {}, { ...ENV, SYSTEM_R2_PUBLIC_URL: 'https://files.example.com' });
  for (const disposition of ['inline', 'attachment']) {
    const url = new URL(await driver.getDownloadUrl('managed/a/b.pdf', undefined, 'שם.pdf', disposition));
    assert.match(url.host, /r2\.example\.com$/);
    assert.ok(url.searchParams.get('X-Amz-Signature'));
    assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
    assert.ok(url.searchParams.get('response-content-disposition').startsWith(disposition));
  }
});

test('an org\'s own storage must be https on the public internet', () => {
  for (const address of ['10.0.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicHttpsUrl('https://s3.example.com'), true);
  for (const url of ['http://s3.example.com', 'https://localhost', 'https://192.168.1.1', 'https://[::1]/', 'ftp://a.com', 'x']) {
    assert.equal(isPublicHttpsUrl(url), false, url);
    assert.throws(
      () => getStorageDriver('byos', { provider: 's3', endpoint: url, bucket: 'b', access_key_id: 'i', secret_access_key: 's' }),
      { code: 'ESTORAGEHOST' },
    );
  }
});

test('a name that resolves to a private address is refused at connection time', async () => {
  const error = await new Promise((resolve) => { publicOnlyLookup('localhost', {}, resolve); });
  assert.equal(error.code, 'ESTORAGEHOST');
});
