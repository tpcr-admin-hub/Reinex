import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServiceForm, serviceFormChanges } from './service-form.js';

const TODAY = '2026-12-25';
const service = {
  id: 's1', name: 'רכיבה', duration_minutes: 45, payment_model: null, color: null, is_active: true,
  default_customer_charge_amount: 15000, price_versions: [], required_forms: [], report_form_id: null, metadata: { source: 'import' },
};
const formOf = (changes = {}) => ({ ...buildServiceForm(service), priceEffectiveDate: TODAY, ...changes });

test('an untouched form sends nothing', () => {
  assert.equal(serviceFormChanges(formOf(), service, TODAY).isEmpty, true);
});

test('a rename sends the name only: not the price, not whether the service is active', () => {
  assert.deepEqual(serviceFormChanges(formOf({ name: ' רכיבה טיפולית ' }), service, TODAY), {
    changes: { name: 'רכיבה טיפולית' }, expected: { name: 'רכיבה' }, isEmpty: false,
  });
});

test('a new price is sent in agorot with its date', () => {
  const { changes, expected } = serviceFormChanges(formOf({ defaultCustomerChargeAmount: '180', priceEffectiveDate: '2027-01-01' }), service, TODAY);
  assert.deepEqual(changes, { default_customer_charge_amount: 18000, price_effective_date: '2027-01-01' });
  assert.deepEqual(expected, { default_customer_charge_amount: 15000 });
});

test("today's price from another date is a price change", () => {
  const { changes } = serviceFormChanges(formOf({ priceEffectiveDate: '2027-01-01' }), service, TODAY);
  assert.deepEqual(changes, { default_customer_charge_amount: 15000, price_effective_date: '2027-01-01' });
});

test('changed prepared answers keep the rest of the metadata', () => {
  const { changes, expected } = serviceFormChanges(formOf({ reportPreanswers: { q1: ['מצוין'] } }), service, TODAY);
  assert.deepEqual(changes, { metadata: { source: 'import', report_preanswers: { q1: ['מצוין'] } } });
  assert.deepEqual(expected, { metadata: { source: 'import' } });
});
