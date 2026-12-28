import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeCrash } from './crash-report.js';
import { ChunkLoadError } from './chunk-reload.js';

describe('describeCrash', () => {
  it('records the place in the code and no personal data', () => {
    const error = new TypeError('Cannot read דנה כהן 0501234567');
    error.stack = 'TypeError: Cannot read דנה כהן 0501234567\n    at Card (https://app.example/assets/StudentDetailPage-a1B2.js:1:2345)';
    const crash = describeCrash(error, { boundary: 'page', hash: '#/students/3f0c9a52-1111-4222-8333-444455556666?name=דנה' });

    assert.equal(crash.code_place, 'StudentDetailPage-a1B2.js:1:2345');
    assert.equal(crash.error_name, 'TypeError');
    assert.equal(crash.boundary, 'page');
    assert.match(crash.route, /^#\/students\/:id/);
    const recorded = decodeURIComponent(JSON.stringify(crash));
    for (const personal of ['דנה', '0501234567', '3f0c9a52']) assert.ok(!recorded.includes(personal), personal);
  });

  it('tells a missing page file from a crash, and survives a thrown non-error', () => {
    assert.equal(describeCrash(new ChunkLoadError(new Error('x')), { boundary: 'page' }).page_file_missing, true);
    assert.deepEqual(describeCrash(null, { boundary: 'root' }), {
      boundary: 'root', route: '#/', error_name: 'Error', code_place: '', page_file_missing: false,
    });
  });
});
