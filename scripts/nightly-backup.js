#!/usr/bin/env node
/**
 * nightly-backup.js
 *
 * Runs the backup of every org through POST /api/backup-run, one group of orgs per request, and exits
 * with 1 unless every request answered 200, at least one org was backed up and nothing failed. Used by
 * .github/workflows/nightly-backup.yml. The repository is public, so the log gets counts and HTTP
 * statuses only, never the response: it names orgs and internal errors.
 *
 *   APP_API_BASE_URL, BACKUP_SERVICE_KEY   required
 */
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const REQUEST_TIMEOUT_MS = 120000;
const MAX_REQUESTS = 500;

/** One line of a failed run. Its message is written by this script, so it is safe to print. */
class BackupRunError extends Error {}

async function requestGroup({ baseUrl, serviceKey, after, fetchImpl, timeoutMs }) {
  let response;
  let payload;
  try {
    response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/backup-run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-backup-service-key': serviceKey },
      body: JSON.stringify(after ? { after } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    payload = await response.json().catch(() => null);
  } catch (error) {
    throw new BackupRunError(error?.name === 'TimeoutError' ? 'the request timed out' : 'the request did not reach the API');
  }

  if (response.status !== 200) throw new BackupRunError(`HTTP status ${response.status}`);
  const { succeeded, failed, next } = payload ?? {};
  if (![succeeded, failed].every((count) => Number.isInteger(count) && count >= 0)) {
    throw new BackupRunError('the response has no backup counts');
  }
  if (next !== null && (typeof next !== 'string' || (after && next <= after))) {
    throw new BackupRunError('the response does not say how to continue');
  }
  return { succeeded, failed, next };
}

/** @returns {Promise<{ ok: boolean, succeeded: number, failed: number }>} */
export async function runNightlyBackup({
  baseUrl, serviceKey, fetchImpl = fetch, log = console.log, timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const total = { succeeded: 0, failed: 0 };
  let after = null;
  let finished = false;
  try {
    for (let request = 1; request <= MAX_REQUESTS && !finished; request += 1) {
      const group = await requestGroup({ baseUrl, serviceKey, after, fetchImpl, timeoutMs });
      total.succeeded += group.succeeded;
      total.failed += group.failed;
      log(`Request ${request}: succeeded=${group.succeeded} failed=${group.failed}`);
      after = group.next;
      finished = after === null;
    }
  } catch (error) {
    if (!(error instanceof BackupRunError)) throw error;
    log(`The backup run stopped: ${error.message}.`);
  }

  const ok = finished && total.succeeded >= 1 && total.failed === 0;
  log(`Backup ${ok ? 'succeeded' : 'FAILED'}: succeeded=${total.succeeded} failed=${total.failed}`);
  return { ok, ...total };
}

async function main() {
  const { APP_API_BASE_URL: baseUrl, BACKUP_SERVICE_KEY: serviceKey } = process.env;
  if (!baseUrl || !serviceKey) {
    console.error('APP_API_BASE_URL and BACKUP_SERVICE_KEY are required.');
    process.exitCode = 1;
    return;
  }
  const { ok } = await runNightlyBackup({ baseUrl, serviceKey });
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`The backup run crashed: ${error?.name || 'Error'}`);
    process.exitCode = 1;
  });
}
