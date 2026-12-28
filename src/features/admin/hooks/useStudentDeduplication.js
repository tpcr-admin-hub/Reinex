import { useEffect, useState } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useOrg } from '@/org/OrgContext';
import { authenticatedFetch } from '@/lib/api-client.js';
import { resolveUserErrorMessage } from '@/lib/error-support.js';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';

function buildQueryParams(orgId, params) {
  const searchParams = new URLSearchParams();
  if (orgId) {
    searchParams.set('org_id', orgId);
  }
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && `${value}`.trim() !== '') {
      searchParams.set(key, value);
    }
  });
  return searchParams;
}

const CHECK_DELAY_MS = 250;

export function useStudentNameSuggestions(nameInput, { excludeStudentId } = {}) {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const [suggestions, setSuggestions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const latest = useLatestRequest();

  useEffect(() => {
    // Begins on every change, so a check that is still on its way never answers for the new text.
    const isCurrent = latest.begin();
    const trimmed = typeof nameInput === 'string' ? nameInput.trim() : '';
    setError('');

    if (!session || !activeOrgId || trimmed.length < 2) {
      setSuggestions([]);
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const searchParams = buildQueryParams(activeOrgId, { query: trimmed });
        const results = await authenticatedFetch(`students-search?${searchParams.toString()}`, { session });
        if (!isCurrent()) return;
        const rows = Array.isArray(results) ? results : [];
        setSuggestions(excludeStudentId ? rows.filter((student) => student.id !== excludeStudentId) : rows);
      } catch (err) {
        if (!isCurrent()) return;
        setSuggestions([]);
        setError(resolveUserErrorMessage(err, 'חיפוש תלמידים דומים נכשל.'));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    }, CHECK_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [nameInput, session, activeOrgId, excludeStudentId, latest]);

  return { suggestions, loading, error };
}

/** Looks for another student with the typed identity number. The number itself is never logged. */
export function useIdentityNumberGuard(identityNumberInput, { excludeStudentId } = {}) {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const [duplicate, setDuplicate] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const latest = useLatestRequest();

  useEffect(() => {
    const isCurrent = latest.begin();
    const trimmed = typeof identityNumberInput === 'string' ? identityNumberInput.trim() : '';
    setError('');

    if (!session || !activeOrgId || !trimmed) {
      setDuplicate(null);
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const searchParams = buildQueryParams(activeOrgId, {
          identity_number: trimmed,
          exclude_id: excludeStudentId,
        });
        const payload = await authenticatedFetch(`students-check-id?${searchParams.toString()}`, { session });
        if (!isCurrent()) return;
        const found = payload?.exists ? payload.student : null;
        setDuplicate(found && found.id !== excludeStudentId ? found : null);
      } catch (err) {
        if (!isCurrent()) return;
        setDuplicate(null);
        setError(resolveUserErrorMessage(err, 'בדיקת מספר הזהות נכשלה.'));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    }, CHECK_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [identityNumberInput, session, activeOrgId, excludeStudentId, latest]);

  return { duplicate, loading, error };
}
