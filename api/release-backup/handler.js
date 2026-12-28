/* eslint-env node */
import { randomBytes } from 'node:crypto';
import { parseRequestBody, readEnv, respond } from '../_shared/org-bff.js';
import { getSupabaseAdminClient } from '../_shared/supabase-admin.js';
import { checkServiceKey } from '../_shared/service-key.js';
import { respondTrackedError } from '../_shared/error-events.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { DUMP_PREFIX, expiredDumps, isDumpKey, newDumpKey } from '../_shared/database-dumps.js';

const UPLOAD_SECONDS = 15 * 60;
const CONTENT_TYPE = 'application/octet-stream';

/**
 * What the release workflow needs from the system (scripts/release-database.js), with the service key.
 * The storage keys stay here: the workflow gets one link that only uploads one new file.
 *   { action: 'plan' }                   the applied migrations
 *   { action: 'start' }                  a new file name and its upload link
 *   { action: 'finish', key, size, md5 } checks what arrived, and deletes the dumps that expired
 */
export function createReleaseBackup({ storage = (env) => getStorageDriver('managed', null, env), client = getSupabaseAdminClient, clock = () => new Date() } = {}) {
  return async function releaseBackup(context, req) {
    const env = readEnv(context);
    const supabase = client(env);
    try {
      const access = checkServiceKey(req, env);
      if (access === 'not_configured') {
        return respondTrackedError(context, req, supabase, { status: 500, message: 'server_misconfigured', error: 'missing_backup_service_key' });
      }
      if (access !== 'ok') return respond(context, 401, { message: 'unauthorized' });

      const body = parseRequestBody(req) ?? {};
      if (body.action === 'plan') {
        const { data, error } = await supabase.from('schema_migrations').select('version, checksum').order('version');
        if (error) throw error;
        return respond(context, 200, { applied: data });
      }
      if (body.action === 'start') {
        const key = newDumpKey(clock(), randomBytes(4).toString('hex'));
        return respond(context, 200, { key, content_type: CONTENT_TYPE, upload_url: await storage(env).getUploadUrl(key, CONTENT_TYPE, UPLOAD_SECONDS) });
      }
      if (body.action === 'finish') {
        const { key, size, md5 } = body;
        if (!isDumpKey(key) || !Number.isInteger(size) || size <= 0 || !/^[0-9a-f]{32}$/.test(String(md5))) {
          return respond(context, 400, { message: 'invalid_dump' });
        }
        const driver = storage(env);
        const file = await driver.exists(key);
        if (!file.exists || file.size !== size || file.etag !== md5) {
          return respond(context, 409, { message: 'dump_not_verified' });
        }
        const expired = expiredDumps(await driver.listByPrefix(DUMP_PREFIX), key, clock().getTime());
        for (const old of expired) await driver.delete(old);
        return respond(context, 200, { verified: true, deleted: expired.length });
      }
      return respond(context, 400, { message: 'invalid_action' });
    } catch (error) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'release_backup_failed', error });
    }
  };
}
