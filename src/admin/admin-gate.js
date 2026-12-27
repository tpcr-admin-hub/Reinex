const MFA_PATH = '/system-admin/mfa';

export const isAdminMfaPath = (pathname) => typeof pathname === 'string' && pathname.startsWith(MFA_PATH);

/**
 * What the admin console may show now. `check` is the last finished check: its answer, and the user
 * and path it was made for. An admin page is shown only after a check found the second factor
 * approved for this user. Any other answer counts only for the path it was made for, so moving from
 * the code screen to another address waits for a new check.
 *
 * @returns {{ view: 'checking' | 'mfa' | 'page' } | { view: 'redirect', to: string }}
 */
export function adminGateView({ check, userId, pathname }) {
  if (!check || !userId || check.userId !== userId) return { view: 'checking' };
  const { result } = check;
  if (result?.authenticated && result.mfaVerified) return { view: 'page' };
  if (check.pathname !== pathname) return { view: 'checking' };
  if (!result?.authenticated) return { view: 'redirect', to: result?.redirectTo || '/login' };
  return isAdminMfaPath(pathname) ? { view: 'mfa' } : { view: 'redirect', to: MFA_PATH };
}
