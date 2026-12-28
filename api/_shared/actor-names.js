/* eslint-env node */
import { selectInChunks } from './query-chunks.js';

/**
 * The names of the people behind audit rows, by user id. Most audit rows store only the id
 * (tenant-audit.js). A user without a name in the profile is left out.
 *
 * @returns {Promise<{ names: Map<string, string>, error: any }>}
 */
export async function loadActorNames(client, userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  const { data, error } = await selectInChunks(
    () => client.from('profiles').select('id, first_name, last_name'),
    'id',
    ids,
  );
  const names = new Map();
  for (const profile of data || []) {
    const name = [profile.first_name, profile.last_name].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
    if (name) names.set(profile.id, name);
  }
  return { names, error };
}
