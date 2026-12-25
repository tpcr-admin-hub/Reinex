import { authenticatedFetch } from '@/lib/api-client.js';
import { getAuthClient } from '@/lib/supabase-manager.js';

/**
 * Impersonation client — handles the browser-side dance of:
 *   1. Stashing the admin's current Supabase session in sessionStorage
 *   2. Swapping to the target user's session, which the server opened, via setSession()
 *   3. On exit: restoring the admin session, then calling the exit endpoint, which
 *      ends the target's session on the server
 *
 * The impersonation metadata is stored in sessionStorage (not localStorage)
 * so it does not outlive the tab. Every action is server-audited regardless.
 */

export const STASH_KEY = 'reinex_impersonation_v1';

export function readStash() {
  try {
    const raw = window.sessionStorage.getItem(STASH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeStash(stash) {
  try {
    window.sessionStorage.setItem(STASH_KEY, JSON.stringify(stash));
  } catch {
    /* noop */
  }
}

function clearStash() {
  try {
    window.sessionStorage.removeItem(STASH_KEY);
  } catch {
    /* noop */
  }
}

function broadcast() {
  try {
    window.dispatchEvent(new CustomEvent('reinex:impersonation-changed'));
  } catch {
    /* noop */
  }
}

/**
 * Starts an impersonation session.
 *
 * @param {{ targetEmail: string, reason: string, durationMinutes?: number, targetOrgId?: string }} params
 * @returns {Promise<{ sessionId: string, targetEmail: string, targetName: string, targetOrgName: string, expiresAt: string }>}
 */
export async function startImpersonation({ targetEmail, reason, durationMinutes, targetOrgId }) {
  if (!targetEmail || !reason) {
    throw new Error('targetEmail and reason are required');
  }

  // 1. The backend records the session and signs in as the target user.
  const body = {
    target_email: targetEmail,
    reason,
    duration_minutes: durationMinutes,
    target_org_id: targetOrgId,
  };

  const payload = await authenticatedFetch('system-admin-impersonation-start', {
    method: 'POST',
    body,
  });

  const sessionId = payload?.session_id;
  if (!payload?.access_token || !payload?.refresh_token || !sessionId) {
    throw new Error('Server did not return an impersonation session.');
  }

  // 2. Stash the admin's current Supabase session BEFORE swapping.
  const authClient = getAuthClient();
  const { data: currentSession } = await authClient.auth.getSession();
  const adminSession = currentSession?.session;
  if (!adminSession?.access_token || !adminSession?.refresh_token) {
    throw new Error('Could not capture the current admin session.');
  }

  const stash = {
    sessionId,
    targetEmail: payload.target_email,
    targetName: payload.target_name,
    targetOrgId: payload.target_org_id,
    targetOrgName: payload.target_org_name,
    startedAt: payload.started_at,
    expiresAt: payload.expires_at,
    admin: {
      userId: adminSession.user?.id || null,
      email: adminSession.user?.email || null,
      accessToken: adminSession.access_token,
      refreshToken: adminSession.refresh_token,
    },
  };
  writeStash(stash);

  // 3. Swap the session in place.
  try {
    const result = await authClient.auth.setSession({
      access_token: payload.access_token,
      refresh_token: payload.refresh_token,
    });
    if (result.error) throw result.error;
  } catch (err) {
    // Swap failed — clear stash and rethrow. The server-side session row is
    // still recorded; it will expire naturally and can be force-ended later.
    clearStash();
    throw new Error(err?.message || 'Failed to switch to the impersonation session.');
  }

  broadcast();
  return {
    sessionId,
    targetEmail: payload.target_email,
    targetName: payload.target_name,
    targetOrgName: payload.target_org_name,
    expiresAt: payload.expires_at,
  };
}

/**
 * Ends the current impersonation session and restores the admin session.
 * Safe to call even if no impersonation is active (no-op).
 */
export async function exitImpersonation({ reason = 'admin_exit' } = {}) {
  const stash = readStash();
  if (!stash) return { status: 'no_active_session' };

  const authClient = getAuthClient();

  // 1. Restore the admin session. It renews the admin's token when that ran out meanwhile, which
  //    the exit endpoint needs.
  let adminSession;
  try {
    const { data, error } = await authClient.auth.setSession({
      access_token: stash.admin.accessToken,
      refresh_token: stash.admin.refreshToken,
    });
    if (error) throw error;
    adminSession = data.session;
  } catch (err) {
    // Never stay signed in as the target user.
    await authClient.auth.signOut({ scope: 'local' }).catch(() => {});
    clearStash();
    broadcast();
    throw new Error(err?.message || 'Failed to restore admin session. Please sign in again.');
  }

  // 2. End the target's session on the server.
  try {
    await authenticatedFetch('system-admin-impersonation-exit', {
      method: 'POST',
      accessToken: adminSession.access_token,
      body: {
        session_id: stash.sessionId,
        reason,
      },
    });
  } catch (err) {
    // The admin is back in their own seat; the queue still lists the session, where it can be revoked,
    // and it cannot be renewed after its time.
    console.warn('system-admin-impersonation-exit call failed; the session ends at its expiry.', err);
  }

  clearStash();
  broadcast();
  return { status: 'ended' };
}

export async function fetchImpersonationSessions({ status = 'all', limit = 50, targetEmail = '' } = {}) {
  const params = { status, limit };
  if (targetEmail) params.target_email = targetEmail;
  return authenticatedFetch('system-admin-impersonation-list', {
    method: 'GET',
    params,
  });
}

/** Opens a route with a full reload, so no data of the previous account stays in memory. */
export function reloadAt(route) {
  window.location.hash = `#${route}`;
  window.location.reload();
}

export function isCurrentlyImpersonating() {
  return Boolean(readStash());
}
