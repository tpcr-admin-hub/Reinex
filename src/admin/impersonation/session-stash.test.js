import test from 'node:test';
import assert from 'node:assert/strict';
import { organizationsInSession } from './session-stash.js';

const ORGS = [{ id: 'a' }, { id: 'b' }];

test('a support session for one org shows that org only, and never another in its place', () => {
  assert.deepEqual(organizationsInSession(ORGS, { targetOrgId: 'b' }), [{ id: 'b' }]);
  assert.deepEqual(organizationsInSession(ORGS, { targetOrgId: 'c' }), []);
});

test('outside a support session, or in one that names no org, every org is shown', () => {
  assert.deepEqual(organizationsInSession(ORGS, null), ORGS);
  assert.deepEqual(organizationsInSession(ORGS, { targetOrgId: null }), ORGS);
});
