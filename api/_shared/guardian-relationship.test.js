import test from 'node:test';
import assert from 'node:assert/strict';
import { readGuardianRelationship } from './guardian-relationship.js';
import { GUARDIAN_RELATIONSHIP_OPTIONS } from '../../src/lib/guardian-relationship.js';

test('a relationship is read from the words people write', () => {
  assert.deepEqual(['אמא', ' אם ', 'אבא', 'Mother', 'מטפלת', 'עצמי'].map(readGuardianRelationship), ['mother', 'mother', 'father', 'mother', 'caretaker', 'self']);
  assert.deepEqual(['סבתא', '', null, undefined].map(readGuardianRelationship), [null, null, null, null]);
});

test('every relationship the screens offer is read back from its code and from its label', () => {
  for (const { value, label } of GUARDIAN_RELATIONSHIP_OPTIONS) {
    assert.equal(readGuardianRelationship(value), value);
    assert.equal(readGuardianRelationship(label), value);
  }
});
