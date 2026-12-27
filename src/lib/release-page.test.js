import test from 'node:test';
import assert from 'node:assert/strict';
import { releasePageAfterNavigation } from './release-page.js';

function pageWith(openLayer) {
  return { body: { style: { pointerEvents: 'none' } }, querySelector: () => openLayer };
}
const now = (run) => { run(); return 1; };

test('a page that was left while a menu was closing can be clicked again', () => {
  const doc = pageWith(null);
  releasePageAfterNavigation(doc, now);
  assert.equal(doc.body.style.pointerEvents, '');
});

test('a dialog that is open on the new page keeps what is behind it blocked', () => {
  const doc = pageWith({});
  releasePageAfterNavigation(doc, now);
  assert.equal(doc.body.style.pointerEvents, 'none');
});

test('another navigation cancels the wait of the one before', () => {
  let cancelled = null;
  releasePageAfterNavigation(pageWith(null), () => 7, (timer) => { cancelled = timer; })();
  assert.equal(cancelled, 7);
});
