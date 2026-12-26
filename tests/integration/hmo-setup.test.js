/* eslint-env node */
/**
 * The setup of a fund and its tracks: a name that is taken is refused with its reason, on adding and
 * on renaming; a track points only to a fund and a service of its own org; and a track whose amounts
 * could not be saved is not left behind without a price.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import providers from '../../api/settings-medical-providers/index.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { call, cleanup, explain, insertRows, rowsOf, seedOrg, startProxy } from './students-fixture.js';

let org;
let foreign;
let proxy;
after(async () => {
  await proxy?.close();
  await cleanupTestOrgs(cleanup);
});
before(async () => {
  const setUp = async (label) => {
    const created = await seedOrg(label);
    const [fund, other] = await insertRows('hmo_providers', ['קופה א', 'קופה ב'].map((name) => ({ org_id: created.orgId, name })));
    const [service] = await insertRows('Services', [{ org_id: created.orgId, name: 'רכיבה', duration_minutes: 45 }]);
    return { ...created, fundId: fund.id, otherFundId: other.id, serviceId: service.id };
  };
  org = await setUp('hmo-setup');
  foreign = await setUp('hmo-setup-foreign');
});

const track = (change = {}) => ({
  entity: 'track', provider_id: org.fundId, service_id: org.serviceId, name: 'מסלול', payment_mode: 'partially_paid_by_hmo',
  default_customer_charge_amount: 4500, default_insurer_claim_amount: 5000, default_post_coverage_policy: 'manual_block', ...change,
});

it('a taken name is refused with its reason, on adding and on renaming', async () => {
  const [first, second] = [await call(providers, org, 'POST', { body: track() }), await call(providers, org, 'POST', { body: track({ name: 'מסלול ב' }) })];
  assert.deepEqual([first.status, second.status], [201, 201], explain(first));
  const secondId = second.body.created.id;
  for (const [method, body, code] of [
    ['POST', { entity: 'provider', name: 'קופה א' }, 'provider_already_exists'],
    ['PUT', { entity: 'provider', id: org.otherFundId, name: 'קופה א' }, 'provider_already_exists'],
    ['POST', track(), 'track_already_exists'],
    ['PUT', track({ id: secondId }), 'track_already_exists'],
  ]) {
    const answer = await call(providers, org, method, { body });
    assert.deepEqual([answer.status, answer.body.message], [409, code], explain(answer));
  }
});

it('a track points only to a fund and a service of its own org', async () => {
  const before = await rowsOf('hmo_provider_tracks', org.orgId);
  for (const [change, code] of [[{ provider_id: foreign.fundId }, 'provider_not_found'], [{ service_id: foreign.serviceId }, 'service_not_found']]) {
    for (const [method, id] of [['POST', undefined], ['PUT', before[0].id]]) {
      const answer = await call(providers, org, method, { body: track({ name: 'זר', id, ...change }) });
      assert.deepEqual([answer.status, answer.body.message], [404, code], explain(answer));
    }
  }
  assert.deepEqual(await rowsOf('hmo_provider_tracks', org.orgId), before);
});

it('a track whose amounts could not be saved is not left without a price', async () => {
  proxy = await startProxy((method, path) => method !== 'GET' && path.includes('hmo_track_price_history'));
  const failed = await call(providers, org, 'POST', { body: track({ name: 'בלי מחיר' }), supabaseUrl: proxy.url });
  assert.equal(failed.status, 500, explain(failed));
  assert.deepEqual(await rowsOf('hmo_provider_tracks', org.orgId, { name: 'בלי מחיר' }), []);
  const again = await call(providers, org, 'POST', { body: track({ name: 'בלי מחיר' }) });
  assert.equal(again.status, 201, explain(again));
});
