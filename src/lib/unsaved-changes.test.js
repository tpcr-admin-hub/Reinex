import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnsavedChanges } from './unsaved-changes.js';

test('there are unsaved changes while at least one form is dirty', () => {
  const forms = createUnsavedChanges();
  assert.equal(forms.hasAny(), false);
  forms.set('report', true);
  forms.set('lesson', true);
  forms.set('report', false);
  assert.equal(forms.hasAny(), true);
  forms.set('lesson', false);
  assert.equal(forms.hasAny(), false);
});

test('clear forgets every form', () => {
  const forms = createUnsavedChanges();
  forms.set('report', true);
  forms.clear();
  assert.equal(forms.hasAny(), false);
});
