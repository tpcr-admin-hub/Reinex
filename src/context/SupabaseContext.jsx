// src/context/SupabaseContext.jsx
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getAuthClient } from '../lib/supabase-manager.js';
import { onConfigActivated, onConfigCleared } from '../runtime/config.js';
import { useRuntimeConfig } from '../runtime/RuntimeConfigContext.jsx';
import { nextSessionStep } from '../auth/session-hold.js';
import { hasUnsavedChanges } from '../lib/unsaved-changes.js';

const SupabaseContext = createContext(undefined);

function mergeSessionReference(previousSession, nextSession) {
  if (!previousSession || !nextSession) {
    return nextSession ?? null;
  }

  const previousUserId = previousSession?.user?.id || null;
  const nextUserId = nextSession?.user?.id || null;
  if (!previousUserId || !nextUserId || previousUserId !== nextUserId) {
    return nextSession;
  }

  Object.keys(previousSession).forEach((key) => {
    if (!(key in nextSession)) {
      delete previousSession[key];
    }
  });

  Object.assign(previousSession, nextSession);
  return previousSession;
}

export const SupabaseProvider = ({ children }) => {
  const runtimeConfig = useRuntimeConfig();
  const [authClient, setAuthClient] = useState(null);
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  // The session ended by itself while a form held unsaved typing: `session` still holds the last one.
  const [sessionHeld, setSessionHeld] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const sessionRef = useRef(null);
  const heldRef = useRef(false);
  const signingOutRef = useRef(false);

  const applySession = useCallback((nextSession) => {
    const step = nextSessionStep({
      current: sessionRef.current,
      next: nextSession,
      held: heldRef.current,
      signingOut: signingOutRef.current,
      hasUnsavedChanges: hasUnsavedChanges(),
    });
    heldRef.current = step === 'hold';
    setSessionHeld(heldRef.current);
    if (heldRef.current) return;

    if (nextSession) {
      signingOutRef.current = false;
      setSigningOut(false);
    }
    sessionRef.current = mergeSessionReference(sessionRef.current, nextSession);
    setSession(sessionRef.current);
  }, []);

  const normalizedConfig = useMemo(() => {
    if (!runtimeConfig?.supabaseUrl || !runtimeConfig?.supabaseAnonKey) {
      return null;
    }
    return {
      supabaseUrl: runtimeConfig.supabaseUrl,
      supabaseAnonKey: runtimeConfig.supabaseAnonKey,
    };
  }, [runtimeConfig?.supabaseUrl, runtimeConfig?.supabaseAnonKey]);

  const supabaseConfigKey = normalizedConfig
    ? `${normalizedConfig.supabaseUrl}::${normalizedConfig.supabaseAnonKey}`
    : null;

  useEffect(() => {
    let isMounted = true;

    function resolveAuthClient() {
      if (!isMounted) {
        return;
      }

      if (!normalizedConfig) {
        setAuthClient(null);
        setSession(null);
        setLoading(true);
        return;
      }

      try {
        const client = getAuthClient();
        setAuthClient((previous) => (previous === client ? previous : client));
      } catch {
        setAuthClient(null);
        setSession(null);
        setLoading(true);
      }
    }

    resolveAuthClient();

    const unsubscribeActivated = onConfigActivated(() => {
      resolveAuthClient();
    });

    const unsubscribeCleared = onConfigCleared(() => {
      if (!isMounted) {
        return;
      }
      setAuthClient(null);
      setSession(null);
      setLoading(true);
    });

    return () => {
      isMounted = false;
      if (typeof unsubscribeActivated === 'function') {
        unsubscribeActivated();
      }
      if (typeof unsubscribeCleared === 'function') {
        unsubscribeCleared();
      }
    };
  }, [normalizedConfig, supabaseConfigKey]);

  useEffect(() => {
    let isMounted = true;
    let unsubscribe = null;

    if (!authClient) {
      setLoading(true);
      setSession(null);
      return () => {
        isMounted = false;
        if (typeof unsubscribe === 'function') {
          unsubscribe();
        }
      };
    }

    setLoading(true);

    authClient
      .auth
      .getSession()
      .then(({ data }) => {
        if (isMounted) {
          applySession(data?.session ?? null);
        }
      })
      .catch((error) => {
        console.error('[SupabaseProvider] Failed to fetch auth session', error);
        if (isMounted) {
          applySession(null);
        }
      })
      .finally(() => {
        if (isMounted) {
          setLoading(false);
        }
      });

    const { data } = authClient.auth.onAuthStateChange((_event, nextSession) => {
      if (isMounted) {
        applySession(nextSession);
      }
    });

    if (data?.subscription) {
      unsubscribe = () => data.subscription.unsubscribe();
    }

    return () => {
      isMounted = false;
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [authClient, applySession]);

  // Only this device: signing out at home must not end the work on the clinic's computer.
  const signOut = useCallback(async () => {
    if (!authClient) throw new Error('שירות ההתחברות אינו זמין כרגע. רעננו את הדף ונסו שוב.');
    signingOutRef.current = true;
    setSigningOut(true);
    const { error } = await authClient.auth.signOut({ scope: 'local' });
    if (error) {
      signingOutRef.current = false;
      setSigningOut(false);
      throw error;
    }
  }, [authClient]);

  const value = useMemo(() => ({
    authClient,
    session,
    user: session?.user ?? null,
    activeOrg: null,
    loading: loading || !authClient,
    sessionHeld,
    signingOut,
    signOut,
  }), [authClient, session, loading, sessionHeld, signingOut, signOut]);

  return (
    <SupabaseContext.Provider value={value}>
      {children}
    </SupabaseContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useSupabase = () => {
  const context = useContext(SupabaseContext);
  if (context === undefined) {
    throw new Error('useSupabase must be used within a SupabaseProvider');
  }
  return context;
};
