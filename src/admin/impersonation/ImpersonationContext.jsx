import React from 'react';
import { exitImpersonation, reloadAt } from './impersonation-client.js';
import { readStash } from './session-stash.js';

/**
 * Provides impersonation state to the rest of the admin shell + app.
 * The banner reads from here. Any component that wants to show "you are
 * impersonating <user>" reads from useImpersonation().
 */

const ImpersonationContext = React.createContext({
  active: false,
  session: null,
  exit: async () => {},
  refreshing: false,
});

function buildSessionView(stash) {
  if (!stash) return null;
  return {
    sessionId: stash.sessionId,
    targetEmail: stash.targetEmail,
    targetName: stash.targetName,
    targetOrgId: stash.targetOrgId,
    targetOrgName: stash.targetOrgName,
    startedAt: stash.startedAt,
    expiresAt: stash.expiresAt,
  };
}

export function ImpersonationProvider({ children }) {
  const [session, setSession] = React.useState(() => buildSessionView(readStash()));
  const [exiting, setExiting] = React.useState(false);

  // Re-read stash on any `reinex:impersonation-changed` event or storage change.
  React.useEffect(() => {
    const sync = () => setSession(buildSessionView(readStash()));
    window.addEventListener('reinex:impersonation-changed', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('reinex:impersonation-changed', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const leave = React.useCallback(async (reason) => {
    setExiting(true);
    try {
      await exitImpersonation({ reason });
      setSession(null);
      // Return to the admin console after restoring the admin session.
      reloadAt('/system-admin/users');
    } catch (error) {
      // The admin session could not be restored: exitImpersonation signed this tab out.
      console.error('Failed to leave the impersonation session', error);
      reloadAt('/login');
    } finally {
      setExiting(false);
    }
  }, []);

  // When its time is over, the session ends the same way as with the Exit button.
  React.useEffect(() => {
    if (!session?.expiresAt) return undefined;
    const msLeft = new Date(session.expiresAt).getTime() - Date.now();
    const timer = window.setTimeout(() => leave('expired'), Math.max(msLeft, 0));
    return () => window.clearTimeout(timer);
  }, [session?.expiresAt, leave]);

  const exit = React.useCallback(() => leave('admin_exit'), [leave]);

  const value = React.useMemo(() => ({
    active: Boolean(session),
    session,
    exit,
    refreshing: exiting,
  }), [session, exit, exiting]);

  return (
    <ImpersonationContext.Provider value={value}>
      {children}
    </ImpersonationContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useImpersonation() {
  return React.useContext(ImpersonationContext);
}
