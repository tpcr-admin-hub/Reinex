/* eslint-env node */
/**
 * Whether an employee gives lessons (docs/product/roles-and-permissions.md, ROLE-10a). It is kept in
 * Employees.employee_type: 'instructor' gives lessons, 'office' does not. The role in the org is separate:
 * a member always gives lessons, and for the office and an admin it is a choice.
 */
import { withOrgScope, withUserMessage } from './org-bff.js';
import { todayKey } from './local-time.js';

const typeFor = (teaches) => (teaches ? 'instructor' : 'office');

/** The refusal while the employee still has a running weekly lesson or a coming one; else null. */
export async function refuseWhileTeaching(client, orgId, employeeId) {
  const [templates, lessons] = await Promise.all([
    withOrgScope(client, 'lesson_templates', orgId).select('id').eq('instructor_employee_id', employeeId)
      .eq('is_active', true).or(`valid_until.is.null,valid_until.gte.${todayKey()}`).limit(1),
    withOrgScope(client, 'lesson_instances', orgId).select('id').eq('instructor_employee_id', employeeId)
      .eq('status', 'scheduled').gte('datetime_start', new Date().toISOString()).limit(1),
  ]);
  const error = templates.error || lessons.error;
  if (error) throw error;
  if (templates.data.length === 0 && lessons.data.length === 0) return null;
  return withUserMessage({
    message: 'יש עדיין שיעורים קבועים או שיעורים עתידיים על שם העובד/ת. יש להעביר או לבטל אותם לפני שמסמנים שאין העברת שיעורים.',
    code: 'employee_still_teaches',
  });
}

/**
 * Sets whether the employee of this account gives lessons. No card, or nothing to change: nothing happens.
 * Returns { refusal } when the employee still teaches, else { changed, employeeId }.
 */
export async function setAccountTeaches(client, orgId, userId, teaches) {
  const { data: employee, error } = await withOrgScope(client, 'Employees', orgId)
    .select('id, employee_type').eq('user_id', userId).limit(1).maybeSingle();
  if (error) throw error;
  if (!employee || employee.employee_type === typeFor(teaches)) return { changed: false, employeeId: employee?.id ?? null };
  if (!teaches) {
    const refusal = await refuseWhileTeaching(client, orgId, employee.id);
    if (refusal) return { refusal };
  }
  const { error: writeError } = await withOrgScope(client, 'Employees', orgId)
    .update({ employee_type: typeFor(teaches) }).eq('id', employee.id);
  if (writeError) throw writeError;
  return { changed: true, employeeId: employee.id };
}
