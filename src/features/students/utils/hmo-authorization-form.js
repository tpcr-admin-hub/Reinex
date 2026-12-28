import { toShekel } from '../../../lib/currency.js';

export function buildEmptyAuthorizationForm() {
  return {
    id: '',
    providerTrackId: '',
    authorizationReference: '',
    authorizedLessons: '',
    coveredCustomerChargeAmount: '',
    coveredInsurerClaimAmount: '',
    postCoveragePolicy: 'service_default',
    postCoverageCustomerChargeAmount: '',
    validFrom: '',
    expiresAt: '',
    reminderDate: '',
    status: 'active',
    notes: '',
  };
}

/** The authorization form of a stored row; amounts in shekels, as the fields show them. */
export function buildFormFromAuthorization(row) {
  return {
    id: row.id,
    providerTrackId: row.provider_track_id || '',
    authorizationReference: row.authorization_reference || '',
    authorizedLessons: row.authorized_lessons ?? '',
    coveredCustomerChargeAmount: row.covered_customer_charge_amount != null ? toShekel(row.covered_customer_charge_amount) : '',
    coveredInsurerClaimAmount: row.covered_insurer_claim_amount != null ? toShekel(row.covered_insurer_claim_amount) : '',
    postCoveragePolicy: row.post_coverage_policy || 'service_default',
    postCoverageCustomerChargeAmount: row.post_coverage_customer_charge_amount != null ? toShekel(row.post_coverage_customer_charge_amount) : '',
    validFrom: row.valid_from || '',
    expiresAt: row.expires_at || '',
    reminderDate: row.reminder_date || '',
    status: row.status || 'active',
    notes: row.notes || '',
  };
}

/** Does the form hold something the opened one did not? A number and its text are the same value. */
export function isAuthorizationFormEdited(form, openedForm) {
  return Object.keys(openedForm).some((key) => String(form?.[key] ?? '') !== String(openedForm[key] ?? ''));
}

/**
 * What is kept in the browser for a form that was left without saving: only an edited form, with
 * the version of the row it was opened on ('' for a new authorization). null means keep nothing.
 */
export function buildAuthorizationDraft(form, openedForm, version) {
  return isAuthorizationFormEdited(form, openedForm) ? { version, form } : null;
}

/**
 * The form of a stored draft, or null when it must not be used: the authorization was saved since
 * the draft was written, or the draft holds nothing the row does not.
 */
export function restoreAuthorizationDraft(draft, openedForm, version) {
  if (!draft?.form || typeof draft.form !== 'object' || draft.version !== version) return null;
  const restored = {};
  for (const key of Object.keys(openedForm)) {
    const value = draft.form[key];
    restored[key] = typeof value === 'string' || typeof value === 'number' ? value : openedForm[key];
  }
  restored.id = openedForm.id;
  return isAuthorizationFormEdited(restored, openedForm) ? restored : null;
}

/**
 * The tracks of the provider on the student's card, and all the others. The card keeps the provider's
 * id, or its name when it was typed before the provider was set up.
 */
export function splitTracksByProvider(tracks, medicalProvider) {
  const isOwn = ({ provider }) => Boolean(medicalProvider) && (provider?.id === medicalProvider || provider?.name === medicalProvider);
  return { own: tracks.filter(isOwn), others: tracks.filter((track) => !isOwn(track)) };
}
