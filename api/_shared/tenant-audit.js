/* eslint-env node */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withoutPersonalValues } from './audit-content.js';
import { reportAuditWriteFailure } from './audit-log.js';
import { UUID_PATTERN } from './org-bff.js';

export const TENANT_AUDIT_RETENTION = {
  CRITICAL: 'critical',
  STANDARD: 'standard',
  DIAGNOSTIC: 'diagnostic',
};

/**
 * The access record of the Privacy Protection (Data Security) Regulations, reg. 10: who opened or
 * took out sensitive information (a student's or client's file, a document, an export). It names the
 * record by type and id only, never its content. action: 'viewed' | 'downloaded' | 'exported'.
 * An attempt that was refused passes refusedReason (the response code) and is saved as
 * access.<type>.<action>.refused; an id that is not a uuid is what the caller typed, so it is left out.
 *
 * The org of a refused request is also only what the caller sent. The entry goes into that org's log
 * when the caller has a membership in it (active or not); otherwise it has no org_id, the org is in
 * metadata.requested_org_id, and one user leaves at most OUTSIDER_REFUSALS_PER_HOUR of them.
 */
export const RECORD_ACCESS_ACTIONS = Object.freeze(['viewed', 'downloaded', 'exported']);
export const OUTSIDER_REFUSALS_PER_HOUR = 5;

async function hasMembership(client, orgId, userId) {
  if (!UUID_PATTERN.test(orgId || '')) return false;
  const { data, error } = await client
    .from('org_memberships').select('id').eq('org_id', orgId).eq('user_id', userId).limit(1);
  if (error) throw error;
  return data.length > 0;
}

async function outsiderRefusalsLastHour(client, userId) {
  const { count, error } = await client
    .from('audit_log')
    .select('id', { count: 'exact', head: true })
    .is('org_id', null)
    .eq('actor_user_id', userId)
    .like('event_type', 'access.%.refused')
    .gte('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  if (error) throw error;
  return count;
}

export async function logRecordAccess(tenantClient, { orgId, userId, resourceType, resourceId = null, action, refusedReason = null }) {
  if (!RECORD_ACCESS_ACTIONS.includes(action)) {
    throw new Error(`record access action must be one of ${RECORD_ACCESS_ACTIONS.join(', ')}`);
  }
  const eventType = `access.${resourceType}.${action}${refusedReason ? '.refused' : ''}`;
  let fromOutside = false;
  if (refusedReason) {
    try {
      fromOutside = !(await hasMembership(tenantClient, orgId, userId));
      if (fromOutside && (await outsiderRefusalsLastHour(tenantClient, userId)) >= OUTSIDER_REFUSALS_PER_HOUR) return null;
    } catch (error) {
      // Whose log it belongs to is not known: the gap is recorded, and the refusal itself stands.
      await reportAuditWriteFailure(tenantClient, { eventType, orgId: null, userId, error });
      return null;
    }
  }
  return logTenantAuditEvent(tenantClient, {
    orgId: fromOutside ? null : orgId,
    actorUserId: userId,
    eventType,
    retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
    resourceType,
    resourceId: resourceId && (!refusedReason || UUID_PATTERN.test(resourceId)) ? String(resourceId) : null,
    details: refusedReason ? { reason: refusedReason } : null,
    metadata: fromOutside && UUID_PATTERN.test(orgId || '') ? { requested_org_id: orgId } : null,
  });
}

/**
 * The names of the fields that differ between two versions of a row (all the filled ones when there
 * is no earlier version). An audit entry holds these names, never the values.
 */
export function changedFieldNames(before, after) {
  const names = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...names]
    .filter((name) => name !== 'updated_at' && !isDeepStrictEqual(before?.[name] ?? null, after?.[name] ?? null))
    .sort();
}

export async function logTenantAuditEvent(tenantClient, params) {
  const payload = {
    correlation_id: params.correlationId || randomUUID(),
    actor_user_id: params.actorUserId || null,
    event_type: params.eventType,
    ...(params.actionCategory ? { action_category: params.actionCategory } : {}),
    retention_category: params.retentionCategory || TENANT_AUDIT_RETENTION.STANDARD,
    resource_type: params.resourceType,
    resource_id: params.resourceId,
    details: withoutPersonalValues(params.details),
    metadata: withoutPersonalValues(params.metadata),
    org_id: params.orgId || null,
  };

  const { data, error } = await tenantClient
    .from('audit_log')
    .insert(payload)
    .select('id, correlation_id')
    .maybeSingle();

  if (error) {
    await reportAuditWriteFailure(tenantClient, {
      eventType: params.eventType,
      orgId: params.orgId || null,
      userId: params.actorUserId || null,
      error,
    });
    return null;
  }

  return data;
}