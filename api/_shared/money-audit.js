/* eslint-env node */
import { logTenantAuditEvent, TENANT_AUDIT_RETENTION } from './tenant-audit.js';

/**
 * Who changed money, in the farm's audit log: a payment, a cancelled payment, a submission to a
 * fund, a rate, office hours or a pay correction. Called after the change was saved, never for a
 * repeated request that saved nothing. The entry holds ids, dates and agorot amounts (before and
 * after when the change replaces a value), never the note; the resource is the person or the fund.
 * A failed write is recorded by logTenantAuditEvent and does not fail the saved change.
 */
export async function logMoneyAudit(client, { orgId, userId, eventType, resourceType, resourceId, details }) {
  return logTenantAuditEvent(client, {
    orgId,
    actorUserId: userId,
    eventType,
    actionCategory: 'finance',
    retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
    resourceType,
    resourceId: resourceId ? String(resourceId) : null,
    details,
  });
}
