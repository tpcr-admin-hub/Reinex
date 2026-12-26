import { authenticatedFetch } from '@/lib/api-client.js';
import { buildStudentUpdateBody } from '@/features/students/utils/student-update.js';

/**
 * Saves the edit form's payload: `{ id, changes, loadedStudent }` (student-update.js). Only the
 * changed fields are sent; returns null without a request when nothing changed.
 */
export async function updateStudentFromForm(payload, { orgId, session, withoutStatus = false } = {}) {
  if (!payload?.id || !orgId) {
    throw new Error('missing_student_update_context');
  }

  const body = buildStudentUpdateBody(payload, { orgId, withoutStatus });
  if (!body) return null;
  return authenticatedFetch(`students-list/${payload.id}`, { method: 'PUT', body, session });
}

/**
 * Changes a student's dated status in one call: active or inactive from `effectiveDate` (today
 * when empty), and for a suspension an optional `returnDate`. The server writes the status
 * versions and removes the undocumented scheduled lessons of the suspension in one transaction.
 * Returns the student with `status_change` (the counts of what changed).
 */
export async function changeStudentStatus(student, { isActive, effectiveDate = '', returnDate = '', notes = '', leaving = false }, { orgId, session } = {}) {
  if (!student?.id || !orgId) {
    throw new Error('missing_student_update_context');
  }
  return authenticatedFetch(`students-list/${student.id}`, {
    method: 'PATCH',
    body: {
      org_id: orgId,
      is_active: Boolean(isActive),
      leaving: leaving || undefined,
      effective_date: effectiveDate || undefined,
      return_date: returnDate || undefined,
      notes: notes || undefined,
    },
    session,
  });
}

export async function fetchStudentById(studentId, { orgId, session } = {}) {
  if (!studentId || !orgId) {
    throw new Error('missing_student_update_context');
  }

  return authenticatedFetch(`students-list/${studentId}`, {
    session,
    params: {
      org_id: orgId,
      _: Date.now(),
    },
  });
}
