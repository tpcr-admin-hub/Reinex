import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from '@/lib/toast.jsx';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { organizationsInSession } from '@/admin/impersonation/session-stash.js';
import { forgetTabOrg, readStoredOrgId, setActiveOrgId as rememberActiveOrg, watchOtherTabsOrg } from '@/lib/active-org.js';
import { useRuntimeConfig } from '@/runtime/RuntimeConfigContext.jsx';
import { useAuth } from '@/auth/AuthContext.jsx';
import { createOrganization as createOrganizationRpc } from '@/api/organizations.js';
import { mapSupabaseError } from '@/org/errors.js';
import OrgSwitchedDialog from '@/org/OrgSwitchedDialog.jsx';

const OrgContext = createContext(null);

function normalizeInvite(record, organizationOverride) {
  if (!record) return null;
  const organization = organizationOverride || record.organizations || record.organization;
  return {
    id: record.id,
    org_id: record.org_id || organization?.id || null,
    email: (record.email || '').toLowerCase(),
    token: record.token || null,
    status: record.status || 'pending',
    invited_by: record.invited_by || null,
    created_at: record.created_at,
    expires_at: record.expires_at || null,
    organization: organization
      ? {
          id: organization.id,
          name: organization.name,
        }
      : null,
  };
}

function normalizeMember(record) {
  if (!record) return null;
  const profile = record.profiles || record.profile || record.user_profile || null;
  return {
    id: record.id,
    org_id: record.org_id,
    user_id: record.user_id,
    role: record.role || 'member',
    created_at: record.created_at,
    email: profile?.email || record.email || null,
    name: profile?.full_name || profile?.name || null,
    profile: profile ? {
      id: profile.id || record.user_id || null,
      first_name: profile.first_name || null,
      last_name: profile.last_name || null,
      full_name: profile.full_name || profile.name || null,
      email: profile.email || record.email || null,
      phone: profile.phone || null,
    } : null,
    invited_at: record.invited_at || null,
    joined_at: record.joined_at || record.created_at || null,
    status: record.status || 'active',
  };
}

export function OrgProvider({ children }) {
  const { status: authStatus, user, session } = useAuth();
  const userId = user?.id || null;
  const userName = user?.name || null;
  const {
    authClient,
  } = useSupabase();
  const runtimeConfig = useRuntimeConfig();
  const requireAuthClient = useCallback(() => {
    if (!authClient) {
      throw new Error('לקוח Supabase אינו זמין. נסו שוב לאחר שהחיבור הושלם.');
    }
    return authClient;
  }, [authClient]);
  const [status, setStatus] = useState('idle');
  const [organizations, setOrganizations] = useState([]);
  // The list as last loaded: right after a refresh, a caller's selectOrg still holds the previous render's state.
  const organizationsRef = useRef([]);
  const [activeOrgId, setActiveOrgId] = useState(null);
  const [activeOrg, setActiveOrg] = useState(null);
  const [incomingInvites, setIncomingInvites] = useState([]);
  const [canCreateOrganizations, setCanCreateOrganizations] = useState(false);
  const [maxOwnedOrganizations, setMaxOwnedOrganizations] = useState(null);
  const [orgMembers, setOrgMembers] = useState([]);
  const [orgInvites, setOrgInvites] = useState([]);
  const [error, setError] = useState(null);
  const [directoryEnabled, setDirectoryEnabled] = useState(false);
  const sessionRef = useRef(session);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // Stable toggles for directory fetching lifecycle
  const enableDirectory = useCallback(() => {
    setDirectoryEnabled((prev) => (prev ? prev : true));
  }, []);
  const disableDirectory = useCallback(() => {
    setDirectoryEnabled((prev) => (prev ? false : prev));
    setOrgMembers([]);
    setOrgInvites([]);
  }, []);
  const [otherOrgChosen, setOtherOrgChosen] = useState(false);
  useEffect(() => watchOtherTabsOrg(setOtherOrgChosen), []);
  const dismissOrgSwitch = useCallback(() => setOtherOrgChosen(false), []);

  const loadingRef = useRef(false);
  const lastUserIdRef = useRef(null);
  const hasRuntimeConfig = Boolean(runtimeConfig?.supabaseUrl && runtimeConfig?.supabaseAnonKey);

  const resetState = useCallback(() => {
    forgetTabOrg();
    setStatus('idle');
    organizationsRef.current = [];
    setOrganizations([]);
    setActiveOrgId(null);
    setActiveOrg(null);
    setIncomingInvites([]);
    setCanCreateOrganizations(false);
    setMaxOwnedOrganizations(null);
    setOrgMembers([]);
    setOrgInvites([]);
    setError(null);
    setDirectoryEnabled(false);
  }, []);

  const loadMemberships = useCallback(async () => {
    if (!userId) {
      resetState();
      return { organizations: [], invites: [] };
    }

    if (!authClient) {
      return { organizations: [], invites: [] };
    }

    if (!sessionRef.current) {
      return { organizations: [], invites: [] };
    }

    loadingRef.current = true;
    setStatus((prev) => (prev === 'idle' ? 'loading' : prev));
    setError(null);

    try {
      const bootstrapName = userName || null;
      await authClient.rpc('ensure_my_profile_exists', {
        p_full_name: bootstrapName,
        p_locale: 'he',
      });

      const payload = await authenticatedFetch('user-context');

      const organizationsPayload = Array.isArray(payload?.organizations)
        ? organizationsInSession(payload.organizations.filter((org) => org && org.id))
        : [];

      const invitesPayload = Array.isArray(payload?.incomingInvites)
        ? payload.incomingInvites.filter(Boolean)
        : [];

      const canCreate = Boolean(payload?.canCreateOrganizations);
      const maxOwned = Number.isInteger(payload?.maxOwnedOrganizations)
        ? payload.maxOwnedOrganizations
        : null;

      organizationsRef.current = organizationsPayload;
      setOrganizations(organizationsPayload);
      setIncomingInvites(invitesPayload);
      setCanCreateOrganizations(canCreate);
      setMaxOwnedOrganizations(maxOwned);

      return { organizations: organizationsPayload, invites: invitesPayload };
    } catch (loadError) {
      console.error('Failed to load organization memberships', loadError);
      // A failed refresh keeps the organisations already on screen.
      setError(loadError);
      throw loadError;
    } finally {
      loadingRef.current = false;
    }
  }, [authClient, userId, userName, resetState]);

  const loadOrgDirectory = useCallback(
    async (orgId, { signal } = {}) => {
      if (!orgId) {
        setOrgMembers([]);
        setOrgInvites([]);
        return;
      }

      if (!sessionRef.current) {
        return;
      }

      try {
        const directoryData = await authenticatedFetch('directory', {
          params: { orgId },
          signal,
        });

        const rawMembers = Array.isArray(directoryData?.members)
          ? directoryData.members
          : Array.isArray(directoryData?.orgMembers)
            ? directoryData.orgMembers
            : Array.isArray(directoryData?.data)
              ? directoryData.data
              : [];
        const normalizedMembers = rawMembers.map((member) => normalizeMember(member)).filter(Boolean);

        const rawInvites = Array.isArray(directoryData?.invites)
          ? directoryData.invites
          : Array.isArray(directoryData?.invitations)
            ? directoryData.invitations
            : [];
        const normalizedInvites = rawInvites
          .map((invite) => normalizeInvite(invite, invite?.organization))
          .filter(Boolean);

        setOrgMembers(normalizedMembers);
        setOrgInvites(normalizedInvites);
      } catch (directoryError) {
        if (directoryError?.name === 'AbortError') {
          return;
        }
        console.error('Failed to load organization directory', directoryError);
        setOrgMembers([]);
        setOrgInvites([]);
      }
    },
    [],
  );

  const determineStatus = useCallback(
    (orgList, currentOrgId) => {
      if (!userId) return 'idle';
      if (loadingRef.current) return 'loading';
      if (!orgList.length) return 'needs-org';
      if (!currentOrgId) return 'needs-selection';
      return 'ready';
    },
    [userId],
  );

  const applyActiveOrg = useCallback(
    (org) => {
      if (!org) {
        setActiveOrgId(null);
        setActiveOrg(null);
        return;
      }

      setActiveOrgId(org.id);
      setActiveOrg(org);
    },
    [],
  );

  useEffect(() => {
    if (!hasRuntimeConfig) {
      return;
    }

    if (authStatus === 'loading') {
      return;
    }

    if (!authClient) {
      return;
    }

    if (!userId) {
      resetState();
      lastUserIdRef.current = null;
      return;
    }

    if (lastUserIdRef.current !== userId) {
      lastUserIdRef.current = userId;
    }

    let isActive = true;

    const initialize = async () => {
      try {
        const { organizations: orgList } = await loadMemberships();
        if (!isActive) return;

        const storedOrgId = readStoredOrgId();
        const existing = orgList.find((item) => item.id === storedOrgId) || orgList[0] || null;
        const currentOrgId = existing?.id || null;
        if (existing) {
          applyActiveOrg(existing);
          rememberActiveOrg(existing.id);
          setOrgMembers([]);
          setOrgInvites([]);
        } else {
          applyActiveOrg(null);
          setOrgMembers([]);
          setOrgInvites([]);
        }
        setStatus(determineStatus(orgList, currentOrgId));
      } catch (initError) {
        if (!isActive) return;
        console.error('Failed to initialize organization context', initError);
        setStatus('error');
      }
    };

    initialize();

    return () => {
      isActive = false;
    };
  }, [authStatus, authClient, userId, loadMemberships, determineStatus, resetState, applyActiveOrg, hasRuntimeConfig]);

  useEffect(() => {
    // Directory (members + invites) lives in the shared org tables and does not depend on tenant runtime config
    if (!hasRuntimeConfig) {
      return;
    }

    if (!activeOrgId) {
      setOrgMembers([]);
      setOrgInvites([]);
      return;
    }

    if (!sessionRef.current) {
      return;
    }

    // Only fetch directory when explicitly enabled (e.g., Settings → Team Members open)
    if (!directoryEnabled) {
      return;
    }

    const abortController = new AbortController();

    const run = async () => {
      try {
        await loadOrgDirectory(activeOrgId, { signal: abortController.signal });
      } catch (error) {
        if (error?.name === 'AbortError') {
          return;
        }
        console.error('Failed to refresh organization directory', error);
      }
    };

    run();

    return () => {
      abortController.abort();
    };
  }, [activeOrgId, loadOrgDirectory, hasRuntimeConfig, directoryEnabled]);

  const selectOrg = useCallback(
    async (orgId) => {
      const orgList = organizationsRef.current;
      if (!orgId) {
        applyActiveOrg(null);
        rememberActiveOrg('');
        setStatus(determineStatus(orgList, null));
        return;
      }

      const next = orgList.find((org) => org.id === orgId);
      if (!next) {
        toast.error('הארגון שנבחר אינו זמין.');
        return;
      }

      applyActiveOrg(next);
      rememberActiveOrg(orgId);
      setOtherOrgChosen(false);
      await loadOrgDirectory(orgId);
      setStatus(determineStatus(orgList, orgId));
    },
    [determineStatus, applyActiveOrg, loadOrgDirectory],
  );

  const refreshOrganizations = useCallback(
    async ({ keepSelection = true } = {}) => {
      if (!userId) return;
      const previousOrgId = keepSelection ? activeOrgId : null;
      const { organizations: orgList } = await loadMemberships();
      const nextActive = keepSelection && previousOrgId
        ? orgList.find((org) => org.id === previousOrgId)
        : orgList[0] || null;
      const nextActiveOrgId = nextActive?.id || null;

      if (nextActive) {
        applyActiveOrg(nextActive);
        rememberActiveOrg(nextActive.id);
        await loadOrgDirectory(nextActive.id);
      } else {
        applyActiveOrg(null);
        setOrgMembers([]);
        setOrgInvites([]);
      }
      setStatus(determineStatus(orgList, nextActiveOrgId));
    },
    [userId, activeOrgId, loadMemberships, applyActiveOrg, loadOrgDirectory, determineStatus],
  );

  const createOrganization = useCallback(
    async ({ name }) => {
      const client = requireAuthClient();
      if (!userId && !sessionRef.current?.user?.id) {
        const { data: authUser, error: authError } = await client.auth.getUser();
        if (authError) {
          console.error('Failed to resolve authenticated user for organization creation', authError);
          throw new Error('לא ניתן היה לאמת את המשתמש. כדאי להתחבר מחדש.');
        }

        if (!authUser?.user?.id) {
          throw new Error('אין משתמש מחובר.');
        }
      }

      const trimmedName = typeof name === 'string' ? name.trim() : '';
      if (!trimmedName) {
        throw new Error('יש להזין שם ארגון.');
      }

      try {
        const effectiveOrgId = await createOrganizationRpc(trimmedName);

        await refreshOrganizations({ keepSelection: false });
        await selectOrg(effectiveOrgId);
        toast.success('הארגון נוצר בהצלחה.');
        return effectiveOrgId;
      } catch (error) {
        console.error('Failed to create organization', error);
        const message = mapSupabaseError(error);
        throw new Error(message);
      }
    },
    [requireAuthClient, userId, refreshOrganizations, selectOrg],
  );

  const removeMember = useCallback(
    async (membershipId) => {
      if (!membershipId) return;
      // Use server endpoint (service role) to bypass RLS and enforce admin checks
      await authenticatedFetch(`/api/org-memberships/${membershipId}`, { method: 'DELETE' });
      if (activeOrgId) {
        await loadOrgDirectory(activeOrgId);
        await refreshOrganizations();
      }
    },
    [activeOrgId, loadOrgDirectory, refreshOrganizations],
  );

  const updateMemberRole = useCallback(
    async (membershipId, role, { teaches } = {}) => {
      if (!membershipId) throw new Error('membership id required');
      const normalized = typeof role === 'string' ? role.trim().toLowerCase() : '';
      if (!['member', 'office', 'admin'].includes(normalized)) {
        throw new Error('תפקיד לא חוקי');
      }
      await authenticatedFetch(`/api/org-memberships/${membershipId}`, {
        method: 'PATCH',
        body: { role: normalized, ...(typeof teaches === 'boolean' ? { teaches } : {}) },
      });
      if (activeOrgId) {
        await loadOrgDirectory(activeOrgId);
      }
    },
    [activeOrgId, loadOrgDirectory],
  );

  const updateMemberName = useCallback(
    async (membershipId, name) => {
      if (!membershipId) throw new Error('membership id required');
      const normalized = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
      if (!normalized) {
        throw new Error('יש להזין שם מלא תקין.');
      }
      await authenticatedFetch(`/api/org-memberships/${membershipId}`, {
        method: 'PATCH',
        body: { fullName: normalized },
      });
      if (activeOrgId) {
        await loadOrgDirectory(activeOrgId);
      }
    },
    [activeOrgId, loadOrgDirectory],
  );

  // Expose org settings (permissions and storage profile) for the active org
  const orgSettings = useMemo(() => {
    if (!activeOrg) {
      return { permissions: {}, storageProfile: null };
    }
    return {
      permissions: activeOrg.permissions ?? {},
      storageProfile: activeOrg.storage_profile ?? null,
    };
  }, [activeOrg]);

  const value = useMemo(
    () => ({
      status,
      error,
      organizations,
      activeOrg,
      activeOrgId,
      incomingInvites,
      canCreateOrganizations,
      maxOwnedOrganizations,
      members: orgMembers,
      pendingInvites: orgInvites,
      selectOrg,
      refreshOrganizations,
      createOrganization,
      removeMember,
      updateMemberRole,
      updateMemberName,
      enableDirectory,
      disableDirectory,
      orgSettings,
    }),
    [
      status,
      error,
      organizations,
      activeOrg,
      activeOrgId,
      incomingInvites,
      canCreateOrganizations,
      maxOwnedOrganizations,
      orgMembers,
      orgInvites,
      selectOrg,
      refreshOrganizations,
      createOrganization,
      removeMember,
      updateMemberRole,
      updateMemberName,
      enableDirectory,
      disableDirectory,
      orgSettings,
    ],
  );

  return (
    <OrgContext.Provider value={value}>
      {children}
      <OrgSwitchedDialog open={otherOrgChosen} onDismiss={dismissOrgSwitch} />
    </OrgContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useOrg() {
  const context = useContext(OrgContext);
  if (!context) {
    throw new Error('useOrg must be used within an OrgProvider');
  }
  return context;
}
