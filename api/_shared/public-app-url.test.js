import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPublicAppHashRouteUrl, resolvePublicAppBaseUrl } from './public-app-url.js';

const DEPLOYED = { SUPABASE_URL: 'https://project.supabase.co', APP_PUBLIC_APP_URL: 'https://app.example.com/' };
const from = (headers) => ({ headers });

test('links use the configured address, whatever address the request names', () => {
  for (const headers of [
    {},
    { origin: 'https://elsewhere.example' },
    { Referer: 'https://elsewhere.example/page' },
    { 'x-forwarded-host': 'elsewhere.example' },
    { host: 'elsewhere.example' },
    { 'x-ms-original-url': 'https://elsewhere.example/api/password-reset' },
    { origin: 'https://app.example.com.elsewhere.example' },
    { origin: 'http://app.example.com' },
    { origin: 'http://localhost:5173' },
    { origin: 'null' },
  ]) {
    assert.equal(resolvePublicAppBaseUrl(from(headers), DEPLOYED), 'https://app.example.com', JSON.stringify(headers));
  }
});

test('an allow-listed origin is used as it is, by full origin, by host and by wildcard', () => {
  const env = { ...DEPLOYED, APP_ALLOWED_PUBLIC_ORIGINS: 'https://one.example, two.example, *.three.example' };
  for (const origin of ['https://one.example', 'https://two.example', 'https://pr-5.three.example']) {
    assert.equal(resolvePublicAppBaseUrl(from({ origin }), env), origin);
  }
  assert.equal(resolvePublicAppBaseUrl(from({ origin: 'https://notthree.example' }), env), 'https://app.example.com');
});

test('with nothing configured the links go to the product address, not to the address of the request', () => {
  const env = { SUPABASE_URL: DEPLOYED.SUPABASE_URL };
  assert.equal(resolvePublicAppBaseUrl(from({ origin: 'https://elsewhere.example' }), env), 'https://reinex.thepcrunners.com');
});

test('local development: with the local Supabase stack the links follow the localhost origin', () => {
  const env = { SUPABASE_URL: 'http://127.0.0.1:54321' };
  assert.equal(resolvePublicAppBaseUrl(from({ origin: 'http://localhost:5173' }), env), 'http://localhost:5173');
  assert.equal(resolvePublicAppBaseUrl(from({ origin: 'https://elsewhere.example' }), env), 'https://reinex.thepcrunners.com');
});

test('a hash route is added without its query', () => {
  assert.equal(buildPublicAppHashRouteUrl(from({}), DEPLOYED, '/update-password?x=1'), 'https://app.example.com/#/update-password');
});
