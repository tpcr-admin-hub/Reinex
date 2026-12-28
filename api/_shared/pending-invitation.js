/* eslint-env node */
import { AUDIT_ACTIONS, AUDIT_CATEGORIES, logAuditEvent } from './audit-log.js';
import { withOrgScope } from './org-bff.js';

/**
 * The invitation of an address that waits for an answer, or null: { invitation, error }. It may have
 * passed its date; inviting again renews this row, so one person has one invitation. Of two, the last.
 */
export async function findPendingInvitation(supabase, orgId, email) {
  const { data, error } = await supabase
    .from('org_invitations')
    .select('id, role, status, expires_at')
    .eq('org_id', orgId)
    .eq('email', email)
    .eq('status', 'pending')
    .order('expires_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return { invitation: data ?? null, error };
}

/** The employee file that a pending invitation was sent for, or null. */
export async function findEmployeeByPendingInvitation(supabase, orgId, invitation) {
  if (!orgId) return null;
  const filters = [
    invitation?.id ? { invitation_pending: { invitation_id: invitation.id } } : null,
    invitation?.token ? { invitation_pending: { invitation_token: invitation.token } } : null,
  ].filter(Boolean);
  for (const filter of filters) {
    const { data, error } = await withOrgScope(supabase, 'Employees', orgId)
      .select('id, org_id, user_id, email, metadata, first_name, last_name, phone, is_active')
      .contains('metadata', filter)
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (data) return data;
  }
  return null;
}

/** The employee's metadata without the invitation. With an id, only when it is that invitation. */
export function withoutPendingInvitation(metadata, invitationId = '') {
  const next = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {};
  if (!invitationId || next.invitation_pending?.invitation_id === invitationId) delete next.invitation_pending;
  return next;
}

/** The file of the employee stops showing an invitation that was cancelled or declined. Throws. */
export async function clearEmployeeInvitation(supabase, invitation) {
  const employee = await findEmployeeByPendingInvitation(supabase, invitation.org_id, { id: invitation.id });
  if (!employee) return;
  const { error } = await withOrgScope(supabase, 'Employees', invitation.org_id)
    .update({ metadata: withoutPendingInvitation(employee.metadata, invitation.id) })
    .eq('id', employee.id);
  if (error) throw error;
}

/**
 * One employee has one open invitation: the one their file names is cancelled when another replaces it
 * (`keepId`), or when they are linked to an account. Throws.
 */
export async function revokeReplacedInvitation(supabase, { orgId, employee, keepId = '', actor }) {
  const invitationId = employee?.metadata?.invitation_pending?.invitation_id;
  if (!invitationId || invitationId === keepId) return;
  const { data, error } = await supabase
    .from('org_invitations')
    .update({ status: 'revoked' })
    .eq('org_id', orgId)
    .eq('id', invitationId)
    .eq('status', 'pending')
    .select('id');
  if (error) throw error;
  if (!data?.length) return;
  await logAuditEvent(supabase, {
    orgId,
    ...actor,
    actionType: AUDIT_ACTIONS.INVITATION_REVOKED,
    actionCategory: AUDIT_CATEGORIES.MEMBERSHIP,
    resourceType: 'invitation',
    resourceId: invitationId,
    details: { employee_id: employee.id, reason: keepId ? 'replaced' : 'employee_linked' },
  });
}

/**
 * Name and phone that a farm already wrote for an invited employee, to fill the empty account form.
 * Suggestions only: the user confirms them, and nothing is saved to the profile here. They go only to
 * the owner of the invited address, so the address must be confirmed.
 */
export async function loadSetupSuggestions(supabase, authUser, now = new Date()) {
  const email = String(authUser?.email || '').trim().toLowerCase();
  if (!email || !authUser?.email_confirmed_at) return null;
  const { data, error } = await supabase
    .from('org_invitations')
    .select('id, org_id, token')
    .eq('email', email)
    .eq('status', 'pending')
    .gt('expires_at', now.toISOString())
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw error;
  for (const invitation of data || []) {
    const employee = await findEmployeeByPendingInvitation(supabase, invitation.org_id, invitation);
    if (employee) {
      return {
        first_name: employee.first_name || '',
        last_name: employee.last_name || '',
        phone: employee.phone || '',
      };
    }
  }
  return null;
}
