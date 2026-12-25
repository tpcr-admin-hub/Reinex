import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { visibleNavItems } from './nav-items.js';

const keys = (options) => visibleNavItems({ sessionReportsEnabled: true, ...options }).map((item) => item.key);

describe('the main menu', () => {
  it('offers an instructor only pages they can use, on a phone too', () => {
    const expected = ['calendar', 'students', 'employees', 'pending-reports', 'settings'];
    assert.deepEqual(keys({ role: 'member' }), expected);
    assert.deepEqual(keys({ role: 'member', phone: true }), expected);
  });

  it('gives the office the finance page and not the admin pages', () => {
    const office = keys({ role: 'office' });
    for (const key of ['financials', 'forms', 'waiting-list', 'one-time-customers']) assert.ok(office.includes(key), key);
    for (const key of ['services', 'import']) assert.ok(!office.includes(key), key);
  });

  it('hides pending reports where session reports are off, and the import on a phone', () => {
    assert.ok(!keys({ role: 'admin', sessionReportsEnabled: false }).includes('pending-reports'));
    assert.ok(keys({ role: 'admin' }).includes('import'));
    assert.ok(!keys({ role: 'admin', phone: true }).includes('import'));
  });
});
