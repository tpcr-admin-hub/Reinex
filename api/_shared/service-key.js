/* eslint-env node */
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value) => createHash('sha256').update(String(value), 'utf8').digest();

/**
 * Whether a machine call (a scheduled job, not a signed-in user) carries the service key in the
 * x-backup-service-key header. 'not_configured' when this deployment has no key: nobody may call then.
 * @returns {'ok' | 'unauthorized' | 'not_configured'}
 */
export function checkServiceKey(req, env) {
  const expected = env?.BACKUP_SERVICE_KEY;
  if (!expected) return 'not_configured';
  const header = Object.entries(req?.headers ?? {}).find(([name]) => name.toLowerCase() === 'x-backup-service-key');
  const supplied = header?.[1];
  return supplied && timingSafeEqual(digest(supplied), digest(expected)) ? 'ok' : 'unauthorized';
}
