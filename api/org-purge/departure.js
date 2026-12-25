/* eslint-env node */
import { isDateKey, todayKey } from '../_shared/local-time.js';

/**
 * Why an org is deleted, checked before anything is: a farm that leaves received its export and signed
 * that keeping the data is now its responsibility (docs/product/privacy-documents.md, form 1). An org
 * that is not a farm leaving (a test, a duplicate) is deleted only when this is said outright.
 *
 * @returns {{ error: string } | { departure: { kind: 'farm_left', export_delivered_on: string, agreement_signed_on: string } | { kind: 'not_a_farm' } }}
 */
export function readDeparture(input, today = todayKey()) {
  if (input?.kind === 'not_a_farm') return { departure: { kind: 'not_a_farm' } };
  if (input?.kind !== 'farm_left') return { error: 'DEPARTURE_KIND_REQUIRED' };
  const { export_delivered_on: exported, agreement_signed_on: signed } = input;
  if (!isDateKey(exported) || exported > today) return { error: 'EXPORT_DELIVERY_REQUIRED' };
  if (!isDateKey(signed) || signed > today) return { error: 'SIGNED_AGREEMENT_REQUIRED' };
  // The farm confirms that it received and opened the export, so it signs on that day or later.
  if (signed < exported) return { error: 'AGREEMENT_BEFORE_EXPORT' };
  return { departure: { kind: 'farm_left', export_delivered_on: exported, agreement_signed_on: signed } };
}
