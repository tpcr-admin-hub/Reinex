import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminGateView } from './admin-gate.js';

const MFA = '/system-admin/mfa';
const DASHBOARD = '/system-admin/dashboard';
const unverified = { authenticated: true, mfaVerified: false };
const verified = { authenticated: true, mfaVerified: true };
const view = (result, checkedPath, pathname, userId = 'admin') => adminGateView({
  check: result && { result, userId: 'admin', pathname: checkedPath }, userId, pathname,
});

describe('adminGateView', () => {
  it('shows no admin page from the code screen before the code is approved (issue #19)', () => {
    assert.deepEqual(view(unverified, MFA, MFA), { view: 'mfa' });
    assert.deepEqual(view(unverified, MFA, DASHBOARD), { view: 'checking' });
    assert.deepEqual(view(unverified, DASHBOARD, DASHBOARD), { view: 'redirect', to: MFA });
  });

  it('shows nothing until the first check ends, or when the user changed', () => {
    assert.deepEqual(view(null, '', DASHBOARD), { view: 'checking' });
    assert.deepEqual(view(verified, DASHBOARD, DASHBOARD, 'other-user'), { view: 'checking' });
  });

  it('keeps the pages open while an approved admin moves between them', () => {
    assert.deepEqual(view(verified, DASHBOARD, '/system-admin/users'), { view: 'page' });
  });

  it('sends a user who is not a system admin away', () => {
    const refused = { authenticated: false, redirectTo: '/' };
    assert.deepEqual(view(refused, DASHBOARD, DASHBOARD), { view: 'redirect', to: '/' });
  });
});
