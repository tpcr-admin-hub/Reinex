/* eslint-env node */
/**
 * Restore of one org from its encrypted backup file. Used by api/restore (an org admin) and
 * api/system-admin-backups (a system admin).
 *
 * A restore never mixes the backup with other data. Into an org that has rows it is refused
 * (`restore_target_not_empty`) unless the caller asks to replace them; then a verified backup of the
 * current data is stored first, every tenant row of the org is deleted, and the backup is written.
 * There is no transaction over the whole restore: a failure stops it at once, is reported as a
 * failure, and is repaired by running the restore again with replacement.
 */
import { withOrgScope } from './org-bff.js';
import { chunkArray } from './query-chunks.js';
import { tablePrimaryKey } from './org-table-reader.js';
import {
  EXPORT_TABLES,
  createVerifiedBackup,
  decryptBackup,
  loadLiveTenantTables,
  validateBackupManifest,
} from './backup-utils.js';
import { appendBackupHistory, buildBeforeRestoreFilename, isManagedBackupFilename } from './backup-history.js';

const INSERT_SIZE = 500;
const DELETE_SIZE = 1000;
const PARALLEL_REQUESTS = 4;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Columns with a foreign key to auth.users, which a backup does not hold. All are ON DELETE SET NULL.
 * backup-restore.test.js checks the list against setup-sql.js.
 */
export const USER_REFERENCE_COLUMNS = Object.freeze({
  SettingsHistory: ['created_by'],
  client_settings_history: ['created_by'],
  employee_attendance_records: ['created_by'],
  employee_leave_balance_events: ['created_by'],
  employee_leave_entries: ['created_by'],
  finance_corrections: ['created_by'],
  forms: ['created_by'],
  hmo_month_closures: ['closed_by', 'voided_by'],
  hmo_track_price_history: ['created_by'],
  instructor_break_templates: ['created_by'],
  instructor_breaks: ['created_by'],
  insurance_submissions: ['created_by', 'voided_by', 'rejected_by', 'resolved_by'],
  lesson_instances: ['created_by'],
  lesson_participants: ['charge_waived_by'],
  one_off_offer_contacts: ['created_by'],
  service_price_history: ['created_by'],
  shared_form_blocks: ['created_by'],
});

/** Columns that reference their own table: written empty, then filled once every row exists. */
export const SELF_REFERENCE_COLUMNS = Object.freeze({
  import_candidates: ['depends_on_candidate_id'],
});

/** A restore that did not happen or did not finish; `code` is the public message of the response. */
export class RestoreError extends Error {
  constructor(code, { status = 500, detail = null, ...facts } = {}) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.status = status;
    this.facts = facts;
  }
}

/** Runs the work a few items at a time and stops at the first error. */
async function runParallel(items, work) {
  for (const group of chunkArray(items, PARALLEL_REQUESTS)) {
    await Promise.all(group.map(work));
  }
}

async function countOrgRows(client, orgId, tables) {
  const counts = {};
  await runParallel(tables, async (table) => {
    const { count, error } = await withOrgScope(client, table, orgId)
      .select(tablePrimaryKey(table), { count: 'exact', head: true });
    if (error || !Number.isInteger(count)) {
      throw new Error(`Failed to count ${table}: ${error?.message || 'the row count is missing'}`);
    }
    counts[table] = count;
  });
  return counts;
}

function sumCounts(counts) {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

/** Deletes an org's rows of one table, 1000 at a time so no statement reaches the time limit. */
async function clearTable(client, table, orgId) {
  const primaryKey = tablePrimaryKey(table);
  for (;;) {
    const { data, error } = await withOrgScope(client, table, orgId)
      .select(primaryKey)
      .order(primaryKey, { ascending: true })
      .range(DELETE_SIZE - 1, DELETE_SIZE - 1);
    if (error) throw new Error(`Failed to clear ${table}: ${error.message}`);
    const last = data?.[0]?.[primaryKey];
    const deletion = withOrgScope(client, table, orgId).delete();
    const { error: deleteError } = await (last ? deletion.lte(primaryKey, last) : deletion);
    if (deleteError) throw new Error(`Failed to clear ${table}: ${deleteError.message}`);
    if (!last) return;
  }
}

/** Children first. history_log goes last, because deleting a tracked row writes to it. */
async function clearOrgData(client, orgId, tables) {
  const order = [...tables].reverse().filter((table) => table !== 'history_log');
  for (const table of [...order, 'history_log']) {
    await clearTable(client, table, orgId);
  }
}

/**
 * The user ids the backup names that have no login in this project (a rebuilt project, or a user
 * deleted since). A foreign key to a missing user would fail the whole table, so those columns are
 * emptied, which is what the database does when a user is deleted. Nothing is dropped silently:
 * `unlinked` says how many values of each column could not be linked.
 */
async function linkUsers(client, manifest) {
  const columnsByTable = { ...USER_REFERENCE_COLUMNS, Employees: ['user_id'] };
  const userIds = new Set();
  for (const [table, columns] of Object.entries(columnsByTable)) {
    for (const row of manifest.tables[table]) {
      for (const column of columns) if (row[column]) userIds.add(row[column]);
    }
  }

  const missing = new Set();
  await runParallel([...userIds], async (userId) => {
    // Employees.user_id has no foreign key, so it can hold something that is not a user id at all.
    const { data, error } = UUID_PATTERN.test(userId)
      ? await client.auth.admin.getUserById(userId)
      : { data: null, error: { status: 404 } };
    if (data?.user) return;
    if (error?.status !== 404) throw new Error(`Failed to look up a user: ${error?.message || 'no answer'}`);
    missing.add(userId);
  });

  const unlinked = {};
  const tables = { ...manifest.tables };
  for (const [table, columns] of Object.entries(columnsByTable)) {
    for (const column of columns) {
      const count = tables[table].filter((row) => missing.has(row[column])).length;
      if (count === 0) continue;
      unlinked[`${table}.${column}`] = count;
      // An employee keeps the old id: no foreign key refuses it, and it shows who had access.
      if (table !== 'Employees') {
        tables[table] = tables[table].map((row) => (missing.has(row[column]) ? { ...row, [column]: null } : row));
      }
    }
  }
  return { tables, unlinked };
}

/**
 * Plain inserts: the org is empty, so a row that exists already is a fault. An upsert would instead
 * overwrite the row, and move it here if it belonged to another org.
 */
async function insertTable(client, table, orgId, rows) {
  const selfReferences = SELF_REFERENCE_COLUMNS[table] ?? [];
  const emptied = Object.fromEntries(selfReferences.map((column) => [column, null]));
  await runParallel(chunkArray(rows, INSERT_SIZE), async (chunk) => {
    const { error } = await withOrgScope(client, table, orgId).insert(chunk.map((row) => ({ ...row, ...emptied })));
    if (error) throw new Error(`Failed to write ${table}: ${error.message}`);
  });

  const linkedRows = rows.filter((row) => selfReferences.some((column) => row[column]));
  await runParallel(chunkArray(linkedRows, INSERT_SIZE), async (chunk) => {
    const { error } = await withOrgScope(client, table, orgId).upsert(chunk, { onConflict: tablePrimaryKey(table) });
    if (error) throw new Error(`Failed to link the rows of ${table}: ${error.message}`);
  });
}

/**
 * Writes a validated manifest into its org and counts the result. `client` comes from
 * createActorClient with historyLogDeleteOptions('restore'). `beforeReplace(existingRecords)` runs
 * before anything is deleted; if it throws, the org is untouched.
 */
export async function restoreTenantData(client, manifest, { replaceExisting = false, beforeReplace = null } = {}) {
  const orgId = manifest.org_id;
  const liveTables = await loadLiveTenantTables(client);
  const tables = EXPORT_TABLES.filter((table) => liveTables.has(table));
  const unwritable = EXPORT_TABLES.filter((table) => !liveTables.has(table) && manifest.tables[table].length > 0);
  if (unwritable.length > 0) {
    throw new RestoreError('restore_schema_mismatch', { detail: `missing tables: ${unwritable.join(', ')}` });
  }

  // Everything that can fail without touching the data comes first.
  const { tables: rowsByTable, unlinked } = await linkUsers(client, manifest);
  const existing = sumCounts(await countOrgRows(client, orgId, tables));
  if (existing > 0) {
    if (!replaceExisting) {
      throw new RestoreError('restore_target_not_empty', { status: 409, existing_records: existing });
    }
    if (beforeReplace) await beforeReplace(existing);
  }

  try {
    if (existing > 0) {
      await clearOrgData(client, orgId, tables);
      const left = sumCounts(await countOrgRows(client, orgId, tables));
      if (left > 0) throw new Error(`${left} rows were added while the org was being cleared`);
    }

    for (const table of tables) {
      await insertTable(client, table, orgId, rowsByTable[table]);
    }

    const restoredCounts = await countOrgRows(client, orgId, tables);
    const wrong = tables.filter((table) => (
      // Writing tracked rows adds the restore's own rows to history_log.
      table === 'history_log'
        ? restoredCounts[table] < rowsByTable[table].length
        : restoredCounts[table] !== rowsByTable[table].length
    ));
    if (wrong.length > 0) {
      throw new Error(`the row count differs from the backup in: ${wrong.join(', ')}`);
    }
  } catch (error) {
    throw new RestoreError('restore_incomplete', { detail: error?.message });
  }

  return { restored: manifest.metadata.total_records, replaced: existing, unlinked };
}

async function loadBackupManifest({ storageDriver, env, orgId, filename }) {
  if (!isManagedBackupFilename(filename, orgId)) {
    throw new RestoreError('backup_file_must_belong_to_org', { status: 403 });
  }

  const { exists } = await storageDriver.exists(filename);
  if (!exists) {
    throw new RestoreError('backup_not_found', { status: 404 });
  }

  const manifest = await decryptBackup(await storageDriver.getFile(filename), env);
  const validation = validateBackupManifest(manifest);
  if (!validation.valid) {
    throw new RestoreError(validation.error, { status: 400 });
  }
  if (manifest.org_id !== orgId) {
    throw new RestoreError('backup_org_mismatch', { status: 403 });
  }
  return manifest;
}

/**
 * The whole restore of one backup file, recorded in the org's backup history as completed or failed.
 * `supabase` is the plain service-role client; `actorClient` writes the org's data.
 */
export async function restoreOrgBackup({
  supabase, actorClient, storageDriver, env, orgId, filename, replaceExisting = false,
}) {
  const manifest = await loadBackupManifest({ storageDriver, env, orgId, filename });

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('id, purged_at')
    .eq('id', orgId)
    .maybeSingle();
  if (orgError) throw orgError;
  if (!org) throw new RestoreError('org_not_found', { status: 404 });

  let previousDataFile = null;
  try {
    const result = await restoreTenantData(actorClient, manifest, {
      replaceExisting,
      beforeReplace: async () => {
        const entry = await createVerifiedBackup({
          client: supabase, storageDriver, env, orgId, filename: buildBeforeRestoreFilename(orgId),
        });
        await appendBackupHistory(supabase, orgId, entry);
        previousDataFile = entry.filename;
      },
    });

    // A restored org is live again: the nightly run must back it up and stop deleting its files.
    if (org.purged_at) {
      const { error } = await supabase.from('organizations').update({ purged_at: null }).eq('id', orgId);
      if (error) throw error;
    }
    await appendBackupHistory(supabase, orgId, {
      type: 'restore',
      status: 'completed',
      timestamp: new Date().toISOString(),
      filename,
      total_records: result.restored,
      previous_data_file: previousDataFile,
      unlinked_users: result.unlinked,
    });
    return { ...result, previous_data_file: previousDataFile, was_purged: Boolean(org.purged_at) };
  } catch (error) {
    if (error?.code !== 'restore_target_not_empty') {
      await appendBackupHistory(supabase, orgId, {
        type: 'restore',
        status: 'failed',
        timestamp: new Date().toISOString(),
        filename,
        previous_data_file: previousDataFile,
        error_message: error?.message || 'restore_failed',
      }).catch((historyError) => {
        console.error('[restore] the failed restore could not be recorded', { orgId, message: historyError?.message });
      });
    }
    throw error;
  }
}
