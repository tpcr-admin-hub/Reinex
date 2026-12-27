import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportActions } from '../src/features/sessions/lib/saved-report.js';

const report = (overrides = {}) => ({ id: 'r', metadata: { authored_by: 'shira', form_schema_snapshot: { sections: [] } }, ...overrides });

test('who wrote the report corrects it, and only the office voids it', () => {
  assert.deepEqual(reportActions(report(), { userId: 'shira' }), { canCorrect: true, canVoid: false });
  assert.deepEqual(reportActions(report(), { userId: 'gal' }), { canCorrect: false, canVoid: false });
  assert.deepEqual(reportActions(report(), { userId: 'rachel', isOffice: true }), { canCorrect: true, canVoid: true });
});

test('a voided or locked report is read only, and one with no saved questions is not corrected', () => {
  const office = { userId: 'rachel', isOffice: true };
  assert.deepEqual(reportActions(report({ voided_at: '2026-12-26T00:00:00Z' }), office), { canCorrect: false, canVoid: false });
  assert.deepEqual(reportActions(report({ locked_at: '2026-12-26T00:00:00Z' }), office), { canCorrect: false, canVoid: false });
  assert.deepEqual(reportActions(report({ metadata: {} }), office), { canCorrect: false, canVoid: true });
  assert.deepEqual(reportActions(null, office), { canCorrect: false, canVoid: false });
});
