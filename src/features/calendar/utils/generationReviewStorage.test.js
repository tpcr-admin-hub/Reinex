import test from 'node:test';
import assert from 'node:assert/strict';
import { previewReplacesReview } from './generationReviewStorage.js';

test('a preview of the saved items keeps the list, so the previewed run can still be started', () => {
  assert.equal(previewReplacesReview('retry_failed'), false);
  assert.equal(previewReplacesReview('full_range'), true);
});
