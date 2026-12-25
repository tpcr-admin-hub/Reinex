import test from 'node:test';
import assert from 'node:assert/strict';

import { readDeparture } from './departure.js';

const TODAY = '2026-12-25';
const left = (change) => readDeparture({ kind: 'farm_left', export_delivered_on: '2026-12-20', agreement_signed_on: '2026-12-22', ...change }, TODAY);

test('a farm that leaves is deleted after its export was delivered and it signed', () => {
  assert.deepEqual(left(), { departure: { kind: 'farm_left', export_delivered_on: '2026-12-20', agreement_signed_on: '2026-12-22' } });
  assert.equal(left({ export_delivered_on: '' }).error, 'EXPORT_DELIVERY_REQUIRED');
  assert.equal(left({ export_delivered_on: '2026-12-26' }).error, 'EXPORT_DELIVERY_REQUIRED');
  assert.equal(left({ agreement_signed_on: undefined }).error, 'SIGNED_AGREEMENT_REQUIRED');
  assert.equal(left({ agreement_signed_on: '2026-12-19' }).error, 'AGREEMENT_BEFORE_EXPORT');
});

test('nothing is assumed: the kind is always said', () => {
  assert.equal(readDeparture(undefined, TODAY).error, 'DEPARTURE_KIND_REQUIRED');
  assert.equal(readDeparture({ kind: 'other' }, TODAY).error, 'DEPARTURE_KIND_REQUIRED');
  assert.deepEqual(readDeparture({ kind: 'not_a_farm' }, TODAY), { departure: { kind: 'not_a_farm' } });
});
