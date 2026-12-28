/* eslint-env node */
/**
 * The built-in questions of a required form (`rf_*`) update the client's card and guardian, whichever
 * link the form was opened by (api/student-required-forms, api/form-submissions).
 *
 * A value that is not valid, or an identity number that belongs to another client, stays in the answers
 * and does not replace the card's; the rest is saved. The caller keeps the other client's id in the
 * submission's metadata, so the office sees it on the form.
 */
import { randomUUID } from 'node:crypto';
import { createOrReuseGuardianByParts, findClientProfileByIdentityNumber, upsertClientGuardianLink } from './client-profiles.js';
import { trackErrorEvent } from './error-events.js';
import { normalizeString, withOrgScope } from './org-bff.js';
import { coerceBirthDate, coerceEmail, coerceIdentityNumber, validateIsraeliPhone } from './student-validation.js';
import { logTenantAuditEvent, TENANT_AUDIT_RETENTION } from './tenant-audit.js';

const GUARDIAN_RELATIONSHIPS = ['father', 'mother', 'caretaker', 'other'];

const digitsOf = (value) => String(value || '').replace(/\D/g, '');
const identityNumberOf = (answers) => coerceIdentityNumber(digitsOf(answers?.rf_identity_number)).value;

/** The id of another client who has the identity number of the answers, or null. Throws on a failed read. */
export async function findIdentityConflict(client, { orgId, clientProfileId, answers }) {
  const identityNumber = identityNumberOf(answers);
  if (!identityNumber) return null;
  const { data, error } = await findClientProfileByIdentityNumber(client, identityNumber, { orgId, excludeId: clientProfileId });
  if (error) throw error;
  return data?.id || null;
}

function readCardValues(answers, identityConflictProfileId) {
  const values = {
    first_name: normalizeString(answers?.rf_first_name),
    last_name: normalizeString(answers?.rf_last_name),
    identity_number: identityConflictProfileId ? null : identityNumberOf(answers),
    phone: validateIsraeliPhone(digitsOf(answers?.rf_phone)).value,
    email: coerceEmail(normalizeString(answers?.rf_email).toLowerCase()).value,
    date_of_birth: coerceBirthDate(answers?.rf_date_of_birth).value,
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value));
}

async function saveCard(context, client, { orgId, clientProfileId, submissionId, values, origin }) {
  const { error } = await withOrgScope(client, 'client_profiles', orgId)
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq('id', clientProfileId);
  if (error) throw error;
  try {
    await logTenantAuditEvent(client, {
      orgId,
      correlationId: randomUUID(),
      actorUserId: null,
      eventType: 'client_profile.required_form_field_update',
      retentionCategory: TENANT_AUDIT_RETENTION.STANDARD,
      resourceType: 'client_profile',
      resourceId: clientProfileId,
      details: { origin, submission_id: submissionId, updated_fields: Object.keys(values) },
    });
  } catch (auditError) {
    context.log?.warn?.('required-form-answers failed to write the audit event', { message: auditError?.message, submissionId });
  }
}

async function saveGuardian(client, { orgId, clientProfileId, answers }) {
  const firstName = normalizeString(answers?.rf_guardian_first_name);
  if (!firstName) return;
  const relationship = normalizeString(answers?.rf_guardian_relationship);
  const { guardianId } = await createOrReuseGuardianByParts(client, {
    orgId,
    firstName,
    lastName: normalizeString(answers?.rf_guardian_last_name) || null,
    phone: digitsOf(answers?.rf_guardian_phone) || null,
    email: normalizeString(answers?.rf_guardian_email).toLowerCase() || null,
  }) || {};
  if (!guardianId) return;
  await upsertClientGuardianLink(client, {
    orgId, clientProfileId, guardianId, relationship: GUARDIAN_RELATIONSHIPS.includes(relationship) ? relationship : 'other',
  });
}

/**
 * Saves the built-in answers of a submitted form. The submission is already kept, so a failure here is
 * tracked for support and does not fail the request.
 */
export async function applyRequiredFormAnswers(context, req, client, { orgId, clientProfileId, submissionId, answers, identityConflictProfileId, origin }) {
  const values = readCardValues(answers, identityConflictProfileId);
  const steps = [
    ['failed_to_update_client_from_form', () => Object.keys(values).length > 0 && saveCard(context, client, { orgId, clientProfileId, submissionId, values, origin })],
    ['failed_to_save_guardian_from_form', () => saveGuardian(client, { orgId, clientProfileId, answers })],
  ];
  for (const [message, run] of steps) {
    try {
      await run();
    } catch (error) {
      context.log?.error?.(message, { message: error?.message, submissionId, clientProfileId });
      await trackErrorEvent(context, req, client, {
        status: 500, message, error, orgId, metadata: { submission_id: submissionId, client_profile_id: clientProfileId },
      });
    }
  }
}
