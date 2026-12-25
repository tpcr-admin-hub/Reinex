/* eslint-env node */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runNightlyBackup } from './nightly-backup.js';

async function run(...answers) {
  const requests = [];
  const lines = [];
  const result = await runNightlyBackup({
    baseUrl: 'https://app.example/',
    serviceKey: 'service-key',
    log: (line) => lines.push(line),
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      const answer = answers[requests.length - 1];
      if (answer instanceof Error) throw answer;
      const [status, body] = answer;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  });
  return { ok: result.ok, requests, log: lines.join('\n') };
}

test('the run succeeds only when an org was backed up and nothing failed', async () => {
  assert.equal((await run([200, { succeeded: 2, failed: 0, errors: [], next: null }])).ok, true);
  assert.equal((await run([200, { succeeded: 0, failed: 0, errors: [], next: null }])).ok, false);
  assert.equal((await run([200, { succeeded: 2, failed: 1, errors: [], next: null }])).ok, false);
});

test('a refused key, a server error, a wrong body and a request without an answer are failures', async () => {
  for (const answer of [
    [401, { message: 'unauthorized' }],
    [500, { message: 'backup_run_failed' }],
    [200, { message: 'ok' }],
    [200, '<html></html>'],
    [200, { succeeded: 1, failed: 0 }],
    [202, { succeeded: 1, failed: 0, next: null }],
    new TypeError('fetch failed'),
  ]) {
    assert.equal((await run(answer)).ok, false, JSON.stringify(answer));
  }
});

test('the groups are followed to the end, and a failure in one still runs the rest', async () => {
  const { ok, requests } = await run(
    [200, { succeeded: 1, failed: 1, next: 'org-1' }],
    [200, { succeeded: 3, failed: 0, next: null }],
  );
  assert.equal(ok, false);
  assert.deepEqual(requests.map((request) => request.body), [{}, { after: 'org-1' }]);
  assert.equal(requests[0].url, 'https://app.example/api/backup-run');
});

test('an answer that repeats the same place stops the run as a failure', async () => {
  const same = [200, { succeeded: 1, failed: 0, next: 'org-1' }];
  const { ok, requests } = await run(same, same);
  assert.equal(ok, false);
  assert.equal(requests.length, 2);
});

test('the public log holds counts only', async () => {
  const { log } = await run([200, {
    succeeded: 1, failed: 1, next: null, errors: [{ org_id: 'secret-org', message: 'secret detail' }],
  }]);
  assert.match(log, /succeeded=1 failed=1/);
  assert.doesNotMatch(log, /secret|app\.example|service-key/);
});
