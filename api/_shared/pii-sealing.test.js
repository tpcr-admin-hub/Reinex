/* eslint-env node */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { it } from 'node:test';

import { SETUP_SQL_SCRIPT } from '../../database/setup-sql.js';

import {
  PII_ERRORS,
  SEALED_RECORDS,
  hasPersonalIdentifiers,
  isRowSealed,
  openRow,
  readPiiKeys,
  sealRow,
} from './pii-sealing.js';

const newKey = () => crypto.randomBytes(32).toString('hex');
const keysOf = (current, old = '') => readPiiKeys({ STUDENT_PII_ENCRYPTION_KEY: current, STUDENT_PII_ENCRYPTION_KEY_OLD: old });
const code = (expected) => (error) => error.code === expected;

const profile = {
  id: 'p1', identity_number: '000000018', phone: '+972500000000', email: null, date_of_birth: '2015-03-04', safety_note: 'אלרגיה לדבורים',
  metadata: { note: 'הערה', list: [1, 2] }, pii_encrypted_data: null,
};
const emptied = (row, sealed) => ({
  ...row, identity_number: null, phone: null, email: null, date_of_birth: null, safety_note: null, metadata: null, pii_encrypted_data: sealed,
});

/** A value in the format from before key ids. */
function sealWithoutKeyId(key, values) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  return [iv, body, cipher.getAuthTag()].map((part) => part.toString('base64')).join(':');
}

it('sealed values open to what they were, and the stored text shows none of them', () => {
  const keys = keysOf(newKey());
  const { sealed, expected } = sealRow(keys, 'client_profiles', profile);
  assert.ok(!sealed.includes(profile.identity_number));
  assert.equal(expected.phone, profile.phone);
  const row = emptied(profile, sealed);
  assert.equal(isRowSealed('client_profiles', row), true);
  assert.deepEqual(openRow(keys, 'client_profiles', row).values, {
    identity_number: '000000018', phone: '+972500000000', date_of_birth: '2015-03-04', safety_note: 'אלרגיה לדבורים', metadata: profile.metadata,
  });
});

it('the API and the database empty the same columns of the same tables', () => {
  const [, list] = SETUP_SQL_SCRIPT.match(/FUNCTION public\.sealed_record_blank[\s\S]*?SELECT '(\{[\s\S]*?\})'::jsonb/);
  assert.deepEqual(JSON.parse(list), SEALED_RECORDS);
});

it('a replaced key still opens, also in the format without a key id', () => {
  const [first, second] = [newKey(), newKey()];
  const { sealed } = sealRow(keysOf(first), 'client_profiles', profile);
  const rotated = keysOf(second, `${newKey()}, ${first}`);
  assert.equal(openRow(rotated, 'client_profiles', emptied(profile, sealed)).values.phone, profile.phone);
  const old = sealWithoutKeyId(first, { phone: '1' });
  assert.deepEqual(openRow(rotated, 'client_profiles', emptied(profile, old)).values, { phone: '1' });
});

it('a missing key, a wrong key and a damaged value each fail with a code', () => {
  const [first, second] = [newKey(), newKey()];
  const { sealed } = sealRow(keysOf(first), 'client_profiles', profile);
  assert.throws(() => openRow(keysOf(second), 'client_profiles', emptied(profile, sealed)), (error) => (
    error.code === PII_ERRORS.KEY_MISSING && error.keyId === keysOf(first).current.id
  ));
  const unreadable = [sealWithoutKeyId(second, { phone: '1' }), 'something', sealed.replace(/:[^:]+$/, `:${'A'.repeat(22)}==`)];
  for (const value of unreadable) {
    assert.throws(() => openRow(keysOf(first), 'client_profiles', emptied(profile, value)), code(PII_ERRORS.UNREADABLE));
  }
});

it('without a valid key nothing is sealed or opened', () => {
  for (const value of [undefined, '', 'short', 'z'.repeat(64)]) {
    assert.throws(() => keysOf(value), code(PII_ERRORS.KEY_NOT_CONFIGURED));
  }
  assert.throws(() => keysOf(newKey(), 'short'), code(PII_ERRORS.KEY_NOT_CONFIGURED));
});

it('a row filled in again after sealing is sealed again and keeps the earlier values', () => {
  const keys = keysOf(newKey());
  const first = sealRow(keys, 'client_profiles', profile);
  const refilled = { ...emptied(profile, first.sealed), phone: '+972500000001' };
  assert.equal(isRowSealed('client_profiles', refilled), false);
  const second = sealRow(keys, 'client_profiles', refilled);
  const opened = openRow(keys, 'client_profiles', emptied(profile, second.sealed));
  assert.deepEqual(opened.values, { phone: '+972500000001' });
  assert.equal(opened.earlier_values[0].identity_number, profile.identity_number);
});

it('a reason with an identity number, a phone or an email is recognised', () => {
  for (const text of ['ת"ז 000000018', 'call 050-0000000', 'a@example.com']) assert.equal(hasPersonalIdentifiers(text), true, text);
  assert.equal(hasPersonalIdentifiers('Court order 12345-06-26'), false);
});
