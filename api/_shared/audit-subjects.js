/* eslint-env node */
import { withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

const personName = (row) => [row?.first_name, row?.last_name].map((part) => String(part || '').trim()).filter(Boolean).join(' ');

const SOURCES = {
  client_profile: { table: 'client_profiles', columns: 'id, first_name, last_name', name: personName },
  student: { table: 'students', columns: 'id, client_profiles(first_name, last_name)', name: (row) => personName(row.client_profiles) },
  lesson_participant: {
    table: 'lesson_participants', columns: 'id, client_profiles(first_name, last_name)', name: (row) => personName(row.client_profiles),
  },
  instructor: { table: 'Employees', columns: 'id, first_name, last_name', name: personName },
  service: { table: 'Services', columns: 'id, name', name: (row) => String(row.name || '').trim() },
  guardian: { table: 'guardians', columns: 'id, first_name, last_name', name: personName },
  hmo_provider: { table: 'hmo_providers', columns: 'id, name', name: (row) => String(row.name || '').trim() },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whom each audit entry is about. The entry keeps only the id (90, "The audit log"), so the name is
 * read now: a sealed or deleted record shows what is left of it, not the old name.
 *
 * @returns {Promise<{ names: Map<string, string>, error: any }>} by `<resource_type>:<id>`
 */
export async function loadAuditSubjectNames(client, orgId, entries) {
  const names = new Map();
  const results = await Promise.all(Object.entries(SOURCES).map(async ([type, source]) => {
    const ids = [...new Set((entries || [])
      .filter((entry) => entry.resource_type === type && UUID.test(entry.resource_id || ''))
      .map((entry) => entry.resource_id))];
    if (!ids.length) return null;
    const { data, error } = await selectInChunks(
      () => withOrgScope(client, source.table, orgId).select(source.columns), 'id', ids,
    );
    for (const row of data || []) {
      const name = source.name(row);
      if (name) names.set(`${type}:${row.id}`, name);
    }
    return error;
  }));
  return { names, error: results.find(Boolean) || null };
}
