/* eslint-env node */
import { withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

const personName = (row) => [row?.first_name, row?.last_name].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
const ownName = (row) => String(row.name || '').trim();
const ofClient = (row) => personName(row.client_profiles);

const SOURCES = {
  client_profile: { table: 'client_profiles', columns: 'id, first_name, last_name', name: personName },
  student: { table: 'students', columns: 'id, client_profiles(first_name, last_name)', name: ofClient },
  lesson_participant: { table: 'lesson_participants', columns: 'id, client_profiles(first_name, last_name)', name: ofClient },
  waiting_list_entry: { table: 'waiting_list_entries', columns: 'id, client_profiles(first_name, last_name)', name: ofClient },
  form_submission: { table: 'form_submissions', columns: 'id, client_profiles(first_name, last_name)', name: ofClient },
  instructor: { table: 'Employees', columns: 'id, first_name, last_name', name: personName },
  guardian: { table: 'guardians', columns: 'id, first_name, last_name', name: personName },
  service: { table: 'Services', columns: 'id, name', name: ownName },
  hmo_provider: { table: 'hmo_providers', columns: 'id, name', name: ownName },
  form: { table: 'forms', columns: 'id, name', name: ownName },
  shared_form_block: { table: 'shared_form_blocks', columns: 'id, name', name: ownName },
  document: { table: 'Documents', columns: 'id, name', name: ownName },
};

/** Record types that the entry calls by another name. */
const SOURCE_OF_RESOURCE = {
  employee: 'instructor', student_file: 'document', instructor_file: 'document', organization_file: 'document',
};
const sourceOf = (entry) => SOURCE_OF_RESOURCE[entry.resource_type] || entry.resource_type;

/** The details that point at a record with a name (one id or a list of ids). */
const SOURCE_OF_DETAIL = {
  service_id: 'service', new_service_id: 'service', desired_service_id: 'service',
  service_ids: 'service', previous_service_ids: 'service', requested_service_ids: 'service',
  instructor_employee_id: 'instructor', new_instructor_employee_id: 'instructor', employee_id: 'instructor',
  student_id: 'student', student_ids: 'student', add_student_ids: 'student', remove_student_ids: 'student',
  identity_number_conflict_student_id: 'student',
  client_profile_id: 'client_profile', client_profile_ids: 'client_profile', identity_number_conflict_client_profile_id: 'client_profile',
  guardian_id: 'guardian', guardian_ids: 'guardian',
  form_id: 'form', form_template_id: 'form', affected_form_ids: 'form',
  hmo_provider_id: 'hmo_provider',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectDetailIds(details, add, insideGuardian = false) {
  if (!details || typeof details !== 'object') return;
  // Whose document it is: a deleted file has no name left, its owner does.
  if (details.entity_type === 'student' || details.entity_type === 'instructor') add(details.entity_type, details.entity_id);
  for (const [key, value] of Object.entries(details)) {
    const type = insideGuardian && key === 'id' ? 'guardian' : SOURCE_OF_DETAIL[key];
    if (type) [value].flat().forEach((id) => add(type, id));
    else collectDetailIds(value, add, insideGuardian || key === 'guardian_change');
  }
}

/**
 * Whom each audit entry is about, and the names behind the ids in its details. The entry keeps only
 * ids (90, "The audit log"), so the names are read now: a sealed or deleted record shows what is left
 * of it, not the old name.
 *
 * @returns {Promise<{ subjects: Map<string, string>, names: Record<string, string>, error: any }>}
 *   subjects by `<resource_type>:<id>`; names by id, for the details
 */
export async function loadAuditSubjectNames(client, orgId, entries) {
  const wanted = new Map(Object.keys(SOURCES).map((type) => [type, new Set()]));
  const add = (type, id) => { if (UUID.test(id || '')) wanted.get(type)?.add(id); };
  for (const entry of entries || []) {
    add(sourceOf(entry), entry.resource_id);
    collectDetailIds(entry.details, add);
  }

  const names = {};
  const results = await Promise.all(Object.entries(SOURCES).map(async ([type, source]) => {
    const ids = [...wanted.get(type)];
    if (!ids.length) return null;
    const { data, error } = await selectInChunks(
      () => withOrgScope(client, source.table, orgId).select(source.columns), 'id', ids,
    );
    for (const row of data || []) {
      const name = source.name(row);
      if (name) names[row.id] = name;
    }
    return error;
  }));

  const subjects = new Map((entries || [])
    .filter((entry) => SOURCES[sourceOf(entry)] && names[entry.resource_id])
    .map((entry) => [`${entry.resource_type}:${entry.resource_id}`, names[entry.resource_id]]));
  return { subjects, names, error: results.find(Boolean) || null };
}
