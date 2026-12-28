/* eslint-env node */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { readAllOrgRows } from './org-table-reader.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

// Platform/control tables are intentionally excluded from tenant backups.
// Update this set whenever platform tables are added in database/setup-sql.js.
const SYSTEM_TABLES = new Set([
  'schema_migrations',
  'organizations',
  'profiles',
  'org_memberships',
  'org_invitations',
  'permission_registry',
  'active_routing',
  'audit_log',
  'impersonation_sessions',
  'admin_data',
  'error_events',
  'email_log',
  'contact_requests',
]);

/**
 * The backup format. 3.0 (stage 7): the status and the prices are dated (migrations 0008, 0010,
 * 0013) and grace_cancellation_requests is gone. 3.1: the claim batches are gone (migration 0015).
 * 3.2: commitments, the lesson locks, the corrections, dashboard_tasks and the old ledger and lesson
 * columns are gone (migration 0020). 3.3: a backup is complete and says how many rows each table has;
 * an older one may be cut at 1000 rows per table.
 * Any other format is refused before anything is written, rather than converted: the old shapes
 * are not supported.
 */
export const BACKUP_FORMAT_VERSION = '3.3';

/** Read the server-managed backup encryption key from env. */
export function keyFromEnv(env = process.env ?? {}) {
  const hex = env?.BACKUP_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('BACKUP_ENCRYPTION_KEY missing or invalid - must be 64 hex chars');
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Encrypt JSON data with server-managed key
 * @param {object} data - Plain JS object to encrypt
 * @param {object} env - Environment variables
 * @returns {Promise<Buffer>} - Encrypted buffer
 */
export async function encryptBackup(data, env = process.env ?? {}) {
  const jsonString = JSON.stringify(data);
  const compressed = await gzipAsync(Buffer.from(jsonString, 'utf8'));
  
  const key = keyFromEnv(env);
  const iv = randomBytes(IV_LENGTH);
  
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  
  // Format: [iv][authTag][encrypted]
  return Buffer.concat([iv, authTag, encrypted]);
}

/**
 * Decrypt backup file with server-managed key
 * @param {Buffer} encryptedData - Encrypted buffer
 * @param {object} env - Environment variables
 * @returns {Promise<object>} - Decrypted JSON object
 */
export async function decryptBackup(encryptedData, env = process.env ?? {}) {
  if (!Buffer.isBuffer(encryptedData) || encryptedData.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error('invalid_backup_format');
  }

  const iv = encryptedData.subarray(0, IV_LENGTH);
  const authTag = encryptedData.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const encrypted = encryptedData.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
  
  const key = keyFromEnv(env);
  
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const decompressed = await gunzipAsync(decrypted);
  
  return JSON.parse(decompressed.toString('utf8'));
}

/**
 * Tenant backup allow-list, ordered parent-first for restore: a table comes after every table it
 * references. backup-utils.test.js checks the order against the foreign keys in setup-sql.js.
 * Includes all org-scoped business tables from setup-sql.js and excludes
 * control/system/auth-managed tables such as organizations, profiles,
 * org_memberships, audit_log, and the other platform-only tables.
 */
export const EXPORT_TABLES = [
  'Settings',
  // Before Services: a service references its report form.
  'forms',
  'Services',
  // After Services: a version references its service.
  'service_price_history',
  'Employees',
  // After Employees: an employee's own version references its employee.
  'SettingsHistory',
  'hmo_providers',
  'guardians',
  'client_profiles',
  // After client_profiles: the dated status and personal price of a client.
  'client_settings_history',
  // After client_profiles: the encrypted copies of a sealed client's records.
  'sealed_client_records',
  'shared_form_blocks',
  'Documents',
  'instructor_profiles',
  'instructor_service_capabilities',
  'instructor_break_templates',
  'instructor_breaks',
  'RateHistory',
  'hmo_provider_tracks',
  'hmo_track_price_history',
  'client_guardians',
  'students',
  'form_shared_block_links',
  'employee_attendance_records',
  'employee_leave_entries',
  'employee_leave_days',
  'employee_leave_balance_events',
  'finance_corrections',
  'otp_challenges',
  'hmo_authorizations',
  'ledger_transactions',
  'lesson_templates',
  'lesson_template_overrides',
  'lesson_template_participants',
  'lesson_instances',
  'lesson_participants',
  // After lesson_participants: a session report references its participant.
  'form_submissions',
  // After form_submissions: an entry references its latest submission.
  'waiting_list_entries',
  // After waiting_list_entries: the calls made about a free place.
  'one_off_offer_contacts',
  'ledger_accounts',
  // After lesson_participants and hmo_authorizations, which it references.
  'insurance_submissions',
  // After hmo_providers, which it references.
  'hmo_month_closures',
  'import_workspaces',
  'import_rows',
  'import_candidates',
  'import_commit_ledger',
  // Last: its rows name lessons, participants, HMO authorizations and client profiles. Restoring
  // those tables above also adds history rows of the restore itself.
  'history_log',
];


/** The tenant tables that exist in the database now. */
export async function loadLiveTenantTables(client) {
  const { data, error } = await client.rpc('get_public_base_tables');

  if (error) {
    throw new Error(`Backup aborted: get_public_base_tables RPC failed: ${error.message}`);
  }

  if (!Array.isArray(data)) {
    throw new Error('Backup aborted: get_public_base_tables RPC returned an invalid payload');
  }

  return new Set(
    data
      .map((row) => row?.table_name)
      .filter((tableName) => typeof tableName === 'string' && tableName.length > 0 && !SYSTEM_TABLES.has(tableName))
  );
}

/**
 * Throws when the database has a tenant table the backup does not know. Returns the listed tables that
 * the database does not have (a migration that has not run yet), which the export skips and names.
 */
async function assertBackupTableCoverage(tenantClient) {
  const liveTables = await loadLiveTenantTables(tenantClient);
  const missingFromBackup = [...liveTables]
    .filter((tableName) => !EXPORT_TABLES.includes(tableName))
    .sort((a, b) => a.localeCompare(b));

  if (missingFromBackup.length > 0) {
    throw new Error(
      `Backup aborted: the following tables exist in the schema but are not included in the backup list: [${missingFromBackup.join(', ')}]. Update EXPORT_TABLES in backup-utils.js to include them.`
    );
  }

  const missingFromLive = EXPORT_TABLES
    .filter((tableName) => !liveTables.has(tableName))
    .sort((a, b) => a.localeCompare(b));

  if (missingFromLive.length > 0) {
    console.warn(
      `[backup] The backup table list includes tables that are missing from the live schema (likely pending migration): [${missingFromLive.join(', ')}]`
    );
  }

  return missingFromLive;
}

/**
 * Export every row of every tenant table of one org. Any table that cannot be read in full throws, so a
 * backup is either complete or it does not exist.
 *
 * @param {object} tenantClient - Supabase service-role client
 * @returns {Promise<object>} - Backup manifest
 */
export async function exportTenantData(tenantClient, orgId) {
  const missingTables = await assertBackupTableCoverage(tenantClient);

  const tables = {};
  // Children first: a row added during the export is then never backed up without its parent.
  for (const table of [...EXPORT_TABLES].reverse()) {
    tables[table] = missingTables.includes(table) ? [] : await readAllOrgRows(tenantClient, table, orgId);
  }

  const tableCounts = Object.fromEntries(EXPORT_TABLES.map((table) => [table, tables[table].length]));
  return {
    version: BACKUP_FORMAT_VERSION,
    schema_version: 'reinex_v2',
    org_id: orgId,
    exported_at: new Date().toISOString(),
    tables: Object.fromEntries(EXPORT_TABLES.map((table) => [table, tables[table]])),
    metadata: {
      total_records: Object.values(tableCounts).reduce((sum, count) => sum + count, 0),
      table_counts: tableCounts,
      missing_tables: missingTables,
    },
  };
}

/**
 * Exports one org, encrypts it, uploads it and reads the stored file back. Returns what
 * organizations.backup_history records about it; throws unless the stored file is byte for byte what
 * was written.
 */
export async function createVerifiedBackup({ client, storageDriver, env, orgId, filename }) {
  const manifest = await exportTenantData(client, orgId);
  const encrypted = await encryptBackup(manifest, env);
  await storageDriver.upload(filename, encrypted, 'application/octet-stream');
  const stored = await storageDriver.getFile(filename);
  if (!Buffer.isBuffer(stored) || !stored.equals(encrypted)) {
    throw new Error('backup_verification_failed: the stored file differs from the backup');
  }
  return {
    type: 'backup',
    status: 'completed',
    verified: true,
    timestamp: new Date().toISOString(),
    filename,
    size_bytes: encrypted.length,
    total_records: manifest.metadata.total_records,
  };
}

/**
 * Validate backup manifest structure: the current format, only known tables, and every table with the
 * number of rows the export counted.
 * @param {object} manifest - Parsed backup JSON
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateBackupManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, error: 'invalid_manifest' };
  }

  if (!manifest.version || !manifest.org_id || !manifest.tables) {
    return { valid: false, error: 'missing_required_fields' };
  }

  if (manifest.version !== BACKUP_FORMAT_VERSION) {
    return { valid: false, error: 'unsupported_manifest_version' };
  }

  const counts = manifest.metadata?.table_counts ?? {};
  const complete = EXPORT_TABLES.every((table) => (
    Array.isArray(manifest.tables[table]) && manifest.tables[table].length === counts[table]
  ));
  if (!complete || Object.keys(manifest.tables).some((table) => !EXPORT_TABLES.includes(table))) {
    return { valid: false, error: 'incomplete_backup' };
  }

  return { valid: true };
}
