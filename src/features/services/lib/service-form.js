import { changedFields } from '../../../lib/changed-fields.js';
import { toAgorot, toShekel } from '../../../lib/currency.js';
import { todayKey } from '../../../lib/local-time.js';

// What the instructor is paid by; the price to the client does not depend on it.
export const PAYMENT_MODEL_LABEL = 'שכר ההדרכה';
export const PAYMENT_MODEL_OPTIONS = [
  { value: 'fixed_rate', label: 'תעריף אחד לשיעור' },
  { value: 'per_student', label: 'תעריף כפול מספר המשתתפים' },
];

export function paymentModelLabel(paymentModel) {
  return PAYMENT_MODEL_OPTIONS.find((option) => option.value === paymentModel)?.label || 'לא הוגדר';
}

function normalizePaymentModel(paymentModel) {
  return PAYMENT_MODEL_OPTIONS.some((option) => option.value === paymentModel) ? paymentModel : '';
}

function normalizeReportPreanswers(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const normalized = {};
  for (const [key, entries] of Object.entries(value)) {
    if (Array.isArray(entries)) {
      normalized[key] = entries.filter((entry) => typeof entry === 'string' && entry.trim());
    }
  }
  return normalized;
}

export function buildServiceForm(service) {
  return {
    id: service?.id || '',
    name: service?.name || '',
    durationMinutes: service?.duration_minutes ?? '',
    paymentModel: normalizePaymentModel(service?.payment_model || ''),
    defaultCustomerChargeAmount: service?.default_customer_charge_amount != null ? toShekel(service.default_customer_charge_amount) : '',
    // The price is dated (service_price_history): a change applies from priceEffectiveDate.
    currentPrice: service?.default_customer_charge_amount ?? null,
    priceVersions: Array.isArray(service?.price_versions) ? service.price_versions : [],
    priceEffectiveDate: todayKey(),
    color: service?.color || '#3b82f6',
    isActive: service?.is_active ?? true,
    requiredForms: Array.isArray(service?.required_forms) ? service.required_forms : [],
    reportFormId: service?.report_form_id || '',
    reportPreanswers: normalizeReportPreanswers(service?.metadata?.report_preanswers),
    metadata: service?.metadata && typeof service.metadata === 'object' ? service.metadata : {},
  };
}

/** The form's values in the shape the API takes; prices are agorot. */
export function serviceFormToBody(form) {
  return {
    name: form.name.trim(),
    duration_minutes: form.durationMinutes === '' ? null : Number(form.durationMinutes),
    payment_model: form.paymentModel || null,
    default_customer_charge_amount: form.defaultCustomerChargeAmount === '' ? null : toAgorot(form.defaultCustomerChargeAmount),
    color: form.color || null,
    is_active: form.isActive,
    required_forms: form.requiredForms,
    report_form_id: form.reportFormId || null,
    metadata: { ...form.metadata, report_preanswers: form.reportPreanswers },
  };
}

/**
 * The edit's request: only the fields that differ from the service the form was opened with, and
 * `expected`, their loaded values. An old open form must not turn a disabled service back on or bring
 * back an old price. A price goes with its date; a date other than today is a price change of its own
 * (the price in force then may be another one).
 */
export function serviceFormChanges(form, loadedService, today = todayKey()) {
  const before = serviceFormToBody(buildServiceForm(loadedService));
  const after = serviceFormToBody(form);
  const { changes, expected } = changedFields(before, after, loadedService);
  const price = 'default_customer_charge_amount';
  const effectiveDate = form.priceEffectiveDate || today;
  if (!(price in changes) && effectiveDate !== today && after[price] !== null) {
    changes[price] = after[price];
    expected[price] = loadedService?.[price] ?? null;
  }
  if (price in changes) changes.price_effective_date = effectiveDate;
  return { changes, expected, isEmpty: Object.keys(changes).length === 0 };
}
