import assert from 'node:assert/strict';
import { test } from 'node:test';

import { templateStopReason } from './template-stop.js';

test('a weekly lesson of a disabled service or instructor says why no lessons are created', () => {
  const on = { is_active: true };
  const off = { is_active: false };
  assert.equal(templateStopReason({ is_active: true, service: on, instructor: on }), '');
  assert.equal(templateStopReason({ is_active: true, service: off, instructor: on }), 'השירות הושבת');
  assert.equal(templateStopReason({ is_active: true, service: on, instructor: off }), 'כרטיס העובד/ת מושבת');
  assert.equal(templateStopReason({ is_active: true, service: off, instructor: off }), 'השירות הושבת • כרטיס העובד/ת מושבת');
  assert.equal(templateStopReason({ is_active: false, service: off, instructor: off }), '', 'a cancelled one needs nothing');
  assert.equal(templateStopReason(null), '');
});
