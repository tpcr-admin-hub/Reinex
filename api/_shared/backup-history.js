/* eslint-env node */
import { utcDateKey, utcFileStamp } from './local-time.js';

export const BACKUP_HISTORY_LIMIT = 100;
export const BACKUP_FILE_PREFIX = 'backups/';
export const BACKUP_FILE_SUFFIX = '.enc';
/** A live org keeps the backups of the last 14 days. */
export const BACKUP_RETENTION_DAYS = 14;
/**
 * A purged org keeps its last backups for 30 days after the purge, so a purge made by mistake can be
 * restored, and then they are deleted (owner decision 2026-12-17).
 */
export const PURGED_ORG_BACKUP_RETENTION_DAYS = 30;
/** The newest good nightly backups of a live org are kept whatever their age. */
export const MIN_KEPT_BACKUPS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** backups/<org>/<date>.enc, or the copy a restore takes first: <date>-<time>-before-restore.enc. */
const BACKUP_KEY_PATTERN = /^backups\/([^/]+)\/(\d{4}-\d{2}-\d{2})(-\d{2}-\d{2}-\d{2}-before-restore)?\.enc$/i;

function parseBackupKey(key) {
  const match = BACKUP_KEY_PATTERN.exec(key || '');
  return match ? { key, orgId: match[1], date: match[2], nightly: !match[3] } : null;
}

export function buildBackupFilename(orgId, date = new Date()) {
  return `${BACKUP_FILE_PREFIX}${orgId}/${utcDateKey(date)}${BACKUP_FILE_SUFFIX}`;
}

export function buildBeforeRestoreFilename(orgId, date = new Date()) {
  return `${BACKUP_FILE_PREFIX}${orgId}/${utcFileStamp(date)}-before-restore${BACKUP_FILE_SUFFIX}`;
}

export function normalizeBackupHistory(history) {
  return Array.isArray(history) ? history.filter((entry) => entry && typeof entry === 'object') : [];
}

export function normalizeBackupTimestamp(entry) {
  const rawTimestamp = entry?.timestamp || entry?.created_at || entry?.exported_at || null;
  const timestampMs = rawTimestamp ? new Date(rawTimestamp).getTime() : 0;

  return {
    rawTimestamp,
    timestampMs: Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : 0,
  };
}

export function isManagedBackupFilename(filename, orgId = null) {
  if (typeof filename !== 'string' || !filename) {
    return false;
  }

  const parsed = parseBackupKey(filename);
  return Boolean(parsed) && (!orgId || parsed.orgId === orgId);
}

export function getCompletedBackupEntries(history, { orgId = null } = {}) {
  return normalizeBackupHistory(history)
    .filter((entry) => (
      entry.type === 'backup'
      && entry.status === 'completed'
      && isManagedBackupFilename(entry.filename, orgId)
    ))
    .map((entry) => {
      const { rawTimestamp, timestampMs } = normalizeBackupTimestamp(entry);
      return {
        ...entry,
        rawTimestamp,
        timestampMs,
      };
    })
    .filter((entry) => entry.timestampMs > 0)
    .sort((a, b) => b.timestampMs - a.timestampMs);
}

export function findLatestCompletedBackup(history, { orgId = null, now = Date.now(), maxAgeMs = null } = {}) {
  const completed = getCompletedBackupEntries(history, { orgId });
  const latest = completed[0] ?? null;
  const recent = typeof maxAgeMs === 'number'
    ? completed.find((entry) => now - entry.timestampMs <= maxAgeMs) ?? null
    : latest;

  return {
    completed,
    latest,
    recent,
  };
}

export function summarizeBackupHistory(history) {
  const entries = normalizeBackupHistory(history).map((entry) => ({
    type: entry?.type || null,
    status: entry?.status || null,
    timestamp: entry?.timestamp || entry?.created_at || entry?.exported_at || null,
    filename: entry?.filename || null,
    size_bytes: entry?.size_bytes || null,
    total_records: entry?.total_records || null,
    error_message: entry?.error_message || null,
  }));

  const latest = entries.length > 0 ? entries[entries.length - 1] : null;

  return {
    count: entries.length,
    latest,
    entries,
  };
}

export async function appendBackupHistory(supabase, orgId, entry, { limit = BACKUP_HISTORY_LIMIT } = {}) {
  const { data: current, error: readError } = await supabase
    .from('organizations')
    .select('backup_history')
    .eq('id', orgId)
    .maybeSingle();

  // Without the stored history, the update below would replace it with this one entry.
  if (readError) {
    throw readError;
  }
  if (!current) {
    throw new Error('organization_not_found');
  }

  const history = normalizeBackupHistory(current.backup_history);
  const updated = [...history, entry].slice(-limit);

  const { error } = await supabase
    .from('organizations')
    .update({ backup_history: updated })
    .eq('id', orgId);

  if (error) {
    throw error;
  }

  return updated;
}

/**
 * The backup files of a live org that may be deleted after its backup of this run. Returns nothing
 * unless `verifiedKey`, the backup just written and read back, is among the files. A file goes only when
 * it is older than 14 days and than that backup, and is not one of the org's 3 newest good nightly
 * backups (the ones its history records as completed). A key that is not a backup file of this org is
 * never returned.
 */
export function selectExpiredOrgBackups({ files, history, orgId, verifiedKey, now = Date.now() }) {
  const backups = (files || [])
    .map((file) => parseBackupKey(file?.key))
    .filter((backup) => backup?.orgId === orgId);
  const verified = backups.find((backup) => backup.key === verifiedKey);
  if (!verified) {
    return [];
  }

  const goodKeys = new Set(getCompletedBackupEntries(history, { orgId }).map((entry) => entry.filename));
  goodKeys.add(verifiedKey);
  const kept = new Set(
    backups
      .filter((backup) => backup.nightly && goodKeys.has(backup.key))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, MIN_KEPT_BACKUPS)
      .map((backup) => backup.key),
  );
  const cutoff = utcDateKey(new Date(now - BACKUP_RETENTION_DAYS * DAY_MS));
  return backups
    .filter((backup) => backup.date < cutoff && backup.date < verified.date && !kept.has(backup.key))
    .map((backup) => backup.key);
}

/**
 * The backup files of purged orgs that may be deleted: 30 days after organizations.purged_at, whatever
 * the file's date. A file of an org that is not in `purgedAtByOrg` is never returned.
 */
export function selectExpiredPurgedOrgBackups({ files, purgedAtByOrg, now = Date.now() }) {
  return (files || [])
    .map((file) => parseBackupKey(file?.key))
    .filter((backup) => {
      const purgedAtMs = Date.parse(purgedAtByOrg.get(backup?.orgId) ?? '');
      return Number.isFinite(purgedAtMs) && now - purgedAtMs >= PURGED_ORG_BACKUP_RETENTION_DAYS * DAY_MS;
    })
    .map((backup) => backup.key);
}
