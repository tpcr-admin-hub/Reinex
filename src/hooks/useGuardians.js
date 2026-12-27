import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { useOrg } from '@/org/OrgContext';
import { toast } from '@/lib/toast.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';

/**
 * Hook for managing guardians (parents, legal representatives)
 * Handles fetching, creating, and managing guardian relationships
 */
export function useGuardians() {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const [guardians, setGuardians] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);

  const fetchGuardians = useCallback(async () => {
    if (!session?.access_token || !activeOrgId) {
      setGuardians([]);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const data = await authenticatedFetch('guardians', { session, params: { org_id: activeOrgId } });
      setGuardians(data?.guardians || []);
    } catch (err) {
      console.error('[useGuardians] Fetch error:', err);
      setError(err);
      setGuardians([]);
    } finally {
      setIsLoading(false);
    }
  }, [session, activeOrgId]);

  useEffect(() => {
    fetchGuardians();
  }, [fetchGuardians]);

  const createGuardian = useCallback(async (guardianData) => {
    if (!session?.access_token || !activeOrgId) {
      throw new Error('Missing authentication or organization context');
    }

    try {
      const data = await authenticatedFetch('guardians', {
        session,
        method: 'POST',
        body: { org_id: activeOrgId, ...guardianData },
      });
      toast.success('אפוטרופוס נוצר בהצלחה');
      
      // Refresh the list
      await fetchGuardians();
      
      return data.guardian;
    } catch (err) {
      console.error('[useGuardians] Create error:', err);
      toast.apiError(err, { fallback: 'הוספת האפוטרופוס נכשלה.' });
      throw err;
    }
  }, [session, activeOrgId, fetchGuardians]);

  return {
    guardians,
    isLoading,
    error,
    fetchGuardians,
    createGuardian,
  };
}
