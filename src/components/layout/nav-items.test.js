import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { visibleNavItems } from './nav-items.js';

const keys = (options) => visibleNavItems({ sessionReportsEnabled: true, ...options }).map((item) => item.key);

describe('the main menu', () => {
  it('offers an instructor only pages they can use', () => {
    assert.deepEqual(keys({ role: 'member' }), ['calendar', 'students', 'employees', 'pending-reports', 'settings']);
  });

  it('gives the office the finance page and not the admin pages', () => {
    const office = keys({ role: 'office' });
    for (const key of ['financials', 'forms', 'waiting-list', 'one-time-customers']) assert.ok(office.includes(key), key);
    assert.ok(!office.includes('services'));
  });

  it('hides pending reports where session reports are off, and leaves the import to the settings', () => {
    assert.ok(!keys({ role: 'admin', sessionReportsEnabled: false }).includes('pending-reports'));
    assert.ok(!visibleNavItems({ role: 'admin', sessionReportsEnabled: true }).some((item) => item.to === '/import-workspaces'));
  });
});
