import { UUID_PATTERN, isAdminOrOffice, isAdminRole, withOrgScope } from './org-bff.js';
import { fetchStudentIdsForSignedInInstructor } from './instructor-student-scope.js';

// Who may do what with the documents of a student, an employee or the organisation. Every document
// endpoint (documents, documents-download, documents-check) asks here, so the rule is in one place.

export const DOCUMENT_ENTITY_TYPES = Object.freeze(['student', 'instructor', 'organization']);

function fullName(person) {
  return [person?.first_name, person?.middle_name, person?.last_name].filter(Boolean).join(' ').trim();
}

const refuse = (status, code) => ({ allowed: false, status, code, entityName: '' });
const allow = (entityName = '') => ({ allowed: true, status: 200, code: null, entityName });

async function readOne(query) {
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * Whether the member may `action` ('read', 'open', 'write', 'edit' or 'delete') documents of this entity.
 * 'read' lists them and 'open' gets the file: the same, except that nobody opens a sealed client's file.
 *
 *   student       admin and office: every student of the org. Others: the students they teach
 *                 (fetchStudentIdsForSignedInInstructor), to read and to add ('write'). Changing the
 *                 details of a document ('edit') and deleting it: admin and office.
 *   instructor    admin and office: every employee of the org. Others: their own, to read and write.
 *                 Delete: admin and office.
 *   organization  admin; the office reads and adds ('write'), without 'edit' and 'delete'; others only
 *                 read, and only when the org shows its documents to members.
 *
 * The entity must exist in the org. Throws when the database cannot answer.
 *
 * @returns {Promise<{ allowed: boolean, status: number, code: string|null, entityName: string }>}
 */
export async function checkDocumentAccess(client, { orgId, userId, role, entityType, entityId, action }) {
  if (!DOCUMENT_ENTITY_TYPES.includes(entityType)) return refuse(400, 'invalid_entity_type');
  if (!UUID_PATTERN.test(String(entityId || ''))) return refuse(400, 'invalid_entity_id');

  if (entityType === 'organization') {
    if (entityId !== orgId) return refuse(404, 'entity_not_found');
    if (isAdminRole(role)) return allow();
    if (isAdminOrOffice(role) && action === 'write') return allow();
    if (action !== 'read' && action !== 'open') return refuse(403, 'admin_required');
    if (isAdminOrOffice(role)) return allow();
    const setting = await readOne(withOrgScope(client, 'Settings', orgId)
      .select('settings_value')
      .eq('key', 'org_documents_member_visibility'));
    return setting?.settings_value === true ? allow() : refuse(403, 'members_cannot_view_org_documents');
  }

  if (entityType === 'instructor') {
    if (action === 'delete' && !isAdminOrOffice(role)) return refuse(403, 'admin_required');
    const employee = await readOne(withOrgScope(client, 'Employees', orgId)
      .select('id, user_id, first_name, middle_name, last_name')
      .eq('id', entityId));
    if (isAdminOrOffice(role)) return employee ? allow(fullName(employee)) : refuse(404, 'entity_not_found');
    return employee && employee.user_id === userId ? allow(fullName(employee)) : refuse(403, 'permission_denied');
  }

  if (!isAdminOrOffice(role)) {
    if (action === 'delete' || action === 'edit') return refuse(403, 'admin_required');
    const { studentIds, error } = await fetchStudentIdsForSignedInInstructor(client, userId, { orgId });
    if (error) throw error;
    if (!studentIds.includes(entityId)) return refuse(403, 'permission_denied');
  }
  const student = await readOne(withOrgScope(client, 'students', orgId)
    .select('id, privacy_status, client_profile:client_profiles(first_name, middle_name, last_name)')
    .eq('id', entityId));
  if (!student) return refuse(404, 'entity_not_found');
  // The files of a sealed client open only through a recovery (api/system-admin-client-privacy).
  if (action === 'open' && student.privacy_status === 'anonymized') return refuse(403, 'client_sealed');
  return allow(fullName(student.client_profile));
}
