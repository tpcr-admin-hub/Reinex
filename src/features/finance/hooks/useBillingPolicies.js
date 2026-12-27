import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { fetchDatedSettings, saveDatedSettings } from '@/features/settings/api/settings.js';
import { todayKey } from '@/lib/local-time.js';
import { setUnsavedChanges } from '@/lib/unsaved-changes.js';
import {
  BILLING_POLICY_KEY,
  BILLING_POLICY_KEYS,
  HMO_NON_ATTENDANCE_POLICY_KEY,
  INSTRUCTOR_EARNINGS_POLICY_KEY,
  buildPolicyVersions,
  changedPolicyKeys,
  readPolicyValue,
} from '@/features/finance/lib/billing-policies.js';

function emptyValues() {
  return Object.fromEntries(BILLING_POLICY_KEYS.map((key) => [key, readPolicyValue(key, null)]));
}

function emptyVersions() {
  return Object.fromEntries(BILLING_POLICY_KEYS.map((key) => [key, []]));
}

/**
 * The lesson billing policies of the settings screens (Settings and Financials save through this
 * hook only). They are dated settings: the screen starts from today's versions, and saving adds a
 * version from `effectiveDate` (default today) for each policy that differs from the version in force
 * on that date. Nothing already charged is re-priced by a save.
 */
export function useBillingPolicies({ session, orgId, enabled = true }) {
  const [values, setValues] = useState(emptyValues);
  const [versions, setVersions] = useState(emptyVersions);
  const [effectiveDate, setEffectiveDate] = useState(() => todayKey());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // A failed load leaves the screen on the defaults, not on the organisation's policies: a save
  // from there would write the defaults over them, so it is refused until a load succeeds.
  const [loadError, setLoadError] = useState(null);
  const loadFailed = loadError !== null;

  const load = useCallback(async () => {
    if (!enabled || !session || !orgId) {
      setValues(emptyValues());
      setVersions(emptyVersions());
      return;
    }
    setLoading(true);
    try {
      const response = await fetchDatedSettings({ session, orgId, keys: BILLING_POLICY_KEYS });
      setValues(Object.fromEntries(BILLING_POLICY_KEYS.map((key) => [key, readPolicyValue(key, response?.[key]?.value)])));
      setVersions(Object.fromEntries(BILLING_POLICY_KEYS.map((key) => [key, response?.[key]?.versions || []])));
      setEffectiveDate(todayKey());
      setLoadError(null);
    } catch (error) {
      console.error('Failed to load the billing policies', error);
      setValues(emptyValues());
      setVersions(emptyVersions());
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  }, [enabled, session, orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const changedKeys = useMemo(
    () => changedPolicyKeys({ values, versions, effectiveDate }),
    [values, versions, effectiveDate],
  );

  const formKey = useId();
  const isDirty = changedKeys.length > 0;
  useEffect(() => {
    setUnsavedChanges(formKey, isDirty);
    return () => setUnsavedChanges(formKey, false);
  }, [formKey, isDirty]);

  const setValue = useCallback((key, next) => {
    setValues((current) => ({
      ...current,
      [key]: typeof next === 'function' ? next(current[key]) : next,
    }));
  }, []);

  /** Saves a version of each changed policy from `effectiveDate`; returns how many were saved. */
  const save = useCallback(async () => {
    if (loadFailed) {
      throw new Error('מדיניות החיוב הנוכחית לא נטענה, ולכן אי אפשר לשמור. רעננו את הדף ונסו שוב.');
    }
    const list = buildPolicyVersions({ values, versions, effectiveDate });
    if (!list.length) return 0;
    if (!effectiveDate) {
      throw new Error('יש לבחור מאיזה תאריך המדיניות בתוקף.');
    }
    setSaving(true);
    try {
      await saveDatedSettings({ session, orgId, versions: list, effectiveDate });
      await load();
      return list.length;
    } finally {
      setSaving(false);
    }
  }, [loadFailed, values, versions, effectiveDate, session, orgId, load]);

  return {
    billingPolicy: values[BILLING_POLICY_KEY],
    setBillingPolicy: (next) => setValue(BILLING_POLICY_KEY, next),
    instructorPolicy: values[INSTRUCTOR_EARNINGS_POLICY_KEY],
    setInstructorPolicy: (next) => setValue(INSTRUCTOR_EARNINGS_POLICY_KEY, next),
    hmoNonAttendancePolicy: values[HMO_NON_ATTENDANCE_POLICY_KEY],
    setHmoNonAttendancePolicy: (next) => setValue(HMO_NON_ATTENDANCE_POLICY_KEY, next),
    versions,
    effectiveDate,
    setEffectiveDate,
    changedKeys,
    loading,
    loadFailed,
    loadError,
    saving,
    save,
    reload: load,
  };
}
