/* eslint-env node */
import { findLatestCompletedBackup } from '../_shared/backup-history.js';
import { findSettingProblems } from '../_shared/env-contract.js';
import { EXPECTED_MIGRATIONS } from '../_shared/schema-version.js';
import { readSupabaseAdminConfig } from '../_shared/supabase-admin.js';

// The nightly backup runs every 24 hours; two more hours cover a late start.
export const BACKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000;
const QUERY_TIMEOUT_MS = 5000;
const ORG_PAGE_SIZE = 200;

/** The first problem decides the public code; the detail (names and counts) is only for the support record. */
const problem = (code, detail) => ({ ready: false, code, detail });

/** Live orgs with no completed backup in the last 26 hours. A new org has that long to get its first. */
export function countOrgsWithoutRecentBackup(orgs, now) {
  return orgs.filter((org) => (
    now - new Date(org.created_at).getTime() > BACKUP_MAX_AGE_MS
    && !findLatestCompletedBackup(org.backup_history, { orgId: org.id, now, maxAgeMs: BACKUP_MAX_AGE_MS }).recent
  )).length;
}

async function countStaleOrgs(client, now) {
  let stale = 0;
  let after = null;
  for (;;) {
    let query = client.from('organizations').select('id, created_at, backup_history').is('purged_at', null);
    if (after) query = query.gt('id', after);
    const { data, error } = await query.order('id', { ascending: true }).limit(ORG_PAGE_SIZE)
      .abortSignal(AbortSignal.timeout(QUERY_TIMEOUT_MS));
    if (error) throw error;
    stale += countOrgsWithoutRecentBackup(data, now);
    if (data.length < ORG_PAGE_SIZE) return stale;
    after = data.at(-1).id;
  }
}

/** The public settings of Supabase Auth. */
async function loadAuthSettings(env) {
  const { supabaseUrl, serviceRoleKey } = readSupabaseAdminConfig(env);
  const response = await fetch(`${supabaseUrl}/auth/v1/settings`, {
    headers: { apikey: serviceRoleKey }, signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`auth settings answered ${response.status}`);
  return response.json();
}

/**
 * Whether this deployment can serve: its settings, the sign-in service, its database, the schema the code expects and a
 * recent backup of every org. Reads only.
 * @returns {Promise<{ ready: boolean, code: string, detail?: string }>}
 */
export async function evaluateReadiness({ env, client, now = Date.now(), readAuthSettings = loadAuthSettings }) {
  const { missing, invalid } = findSettingProblems(env);
  if (missing.length || invalid.length || !client) {
    return problem('settings_incomplete', `missing: ${missing.join(', ') || '-'}; wrong format: ${invalid.join(', ') || '-'}`);
  }
  try {
    // An invitation belongs to the owner of its address, so Supabase must confirm addresses.
    const auth = await readAuthSettings(env);
    if (auth.mailer_autoconfirm !== false) return problem('settings_incomplete', 'Supabase Auth: "Confirm email" must be on');

    const { data, error } = await client.from('schema_migrations').select('version')
      .abortSignal(AbortSignal.timeout(QUERY_TIMEOUT_MS));
    if (error) throw error;
    const applied = new Set(data.map((row) => row.version));
    const pending = EXPECTED_MIGRATIONS.filter((version) => !applied.has(version));
    if (pending.length) return problem('schema_behind', `not applied: ${pending.join(', ')}`);

    const stale = await countStaleOrgs(client, now);
    if (stale) return problem('backup_overdue', `${stale} orgs have no completed backup in the last 26 hours`);
  } catch (error) {
    return problem('database_unavailable', error);
  }
  return { ready: true, code: 'ready' };
}
