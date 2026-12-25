/* eslint-env node */
import { DATED_SETTING_KEYS } from './dated-settings.js';

// What a member who is not admin, owner or office does not receive: money. An instructor sees their
// students, marks who came and writes the session up; prices, charges, funds and pay are the office's.
// The rule: docs/product/roles-and-permissions.md. Every endpoint that answers an instructor with a row
// holding money passes it through here, so the fields are named in one place.

const omit = (row, fields) => Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));

const STUDENT_MONEY_FIELDS = ['special_rate', 'special_rate_next', 'special_rate_next_on', 'finance_payment_source'];
const SERVICE_MONEY_FIELDS = ['default_customer_charge_amount', 'price_next', 'price_next_on', 'price_versions', 'payment_model'];
const PARTICIPANT_MONEY_FIELDS = [
  'hmo_coverage', 'agreed_price_agorot', 'charge_waived_at', 'charge_waived_by', 'charge_waiver_reason', 'pricing_breakdown',
];

export function withoutStudentMoney(student) {
  if (!student || typeof student !== 'object') return student;
  const view = omit(student, STUDENT_MONEY_FIELDS);
  if (view.client_profile && typeof view.client_profile === 'object') {
    view.client_profile = omit(view.client_profile, STUDENT_MONEY_FIELDS);
  }
  return view;
}

export function withoutServiceMoney(service) {
  return service && typeof service === 'object' ? omit(service, SERVICE_MONEY_FIELDS) : service;
}

export function withoutTemplateMoney(template) {
  return template && typeof template === 'object' ? omit(template, ['price_override']) : template;
}

/**
 * A lesson with its participants. Of a participant's metadata only the note stays, and of the lesson's
 * the scheduling facts: the rest says who pays and whether the lesson counts for pay.
 */
export function withoutLessonMoney(lesson) {
  if (!lesson || typeof lesson !== 'object') return lesson;
  const view = { ...lesson, metadata: omit(lesson.metadata || {}, ['attendance_resolution_snapshots']) };
  if (Array.isArray(lesson.participants)) {
    view.participants = lesson.participants.map((participant) => ({
      ...omit(participant, PARTICIPANT_MONEY_FIELDS),
      metadata: typeof participant?.metadata?.notes === 'string' ? { notes: participant.metadata.notes } : {},
    }));
  }
  return view;
}

/** Organisation settings that decide charges or pay. */
export function isMoneySettingKey(key) {
  return DATED_SETTING_KEYS.includes(key);
}
