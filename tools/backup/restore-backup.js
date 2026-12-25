/* eslint-env node */
/**
 * Restores one organisation from its encrypted backup, from a computer: the same code as the system
 * admin screen (api/_shared/backup-restore.js), without the 45-second limit of an API request.
 *
 *   node tools/backup/restore-backup.js <orgId> <YYYY-MM-DD | backup file key> [--replace-existing]
 *
 * It asks to type the org id before it starts. Reads the environment like the API: SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY, SYSTEM_R2_*, BACKUP_ENCRYPTION_KEY.
 */
import process from 'node:process';
import { createInterface } from 'node:readline/promises';

import { restoreOrgBackup } from '../../api/_shared/backup-restore.js';
import { createActorClient, historyLogDeleteOptions } from '../../api/_shared/history-actor.js';
import { AUDIT_ACTIONS, AUDIT_CATEGORIES, logSystemAuditEvent } from '../../api/_shared/audit-log.js';
import { getSupabaseAdminClient, readSupabaseAdminConfig } from '../../api/_shared/supabase-admin.js';
import { getStorageDriver } from '../../api/cross-platform/storage-drivers/index.js';

async function confirmOrg(orgId, host) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`Restoring into the database at ${host}. Type the org id to continue: `);
  prompt.close();
  return answer.trim() === orgId;
}

async function main() {
  const args = process.argv.slice(2);
  const replaceExisting = args.includes('--replace-existing');
  const [orgId, backup] = args.filter((arg) => !arg.startsWith('--'));
  if (!orgId || !backup) {
    throw new Error('Usage: node tools/backup/restore-backup.js <orgId> <YYYY-MM-DD | backup file key> [--replace-existing]');
  }
  const { env } = process;
  const supabase = getSupabaseAdminClient(env);
  if (!supabase) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const storageDriver = getStorageDriver('managed', null, env);
  if (!await confirmOrg(orgId, new URL(readSupabaseAdminConfig(env).supabaseUrl).host)) {
    throw new Error('The org id does not match. Nothing was changed.');
  }

  const filename = backup.startsWith('backups/') ? backup : `backups/${orgId}/${backup}.enc`;
  const result = await restoreOrgBackup({
    supabase,
    actorClient: createActorClient(env, { system: 'restore' }, historyLogDeleteOptions('restore')),
    storageDriver,
    env,
    orgId,
    filename,
    replaceExisting,
  });
  await logSystemAuditEvent(supabase, {
    orgId,
    actionType: AUDIT_ACTIONS.BACKUP_RESTORED,
    actionCategory: AUDIT_CATEGORIES.BACKUP,
    resourceType: 'backup',
    resourceId: filename,
    details: result,
    metadata: { source: 'tools/backup/restore-backup.js' },
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(`Restore failed: ${error.message}`);
  if (error.code === 'restore_target_not_empty') {
    console.error(`The org has ${error.facts.existing_records} rows. --replace-existing deletes them after storing a copy.`);
  }
  process.exitCode = 1;
});
