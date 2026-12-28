/** A token closer than this to its end is refreshed before a request. */
const EXPIRY_MARGIN_SECONDS = 60;

/**
 * The access token of a session a screen holds, when it is safe to send as it is. Otherwise '',
 * and the caller asks the auth client, which refreshes an expired session. After a laptop wakes
 * from sleep, the held token can be expired before the auth client's own refresh runs.
 */
export function usableSessionToken(session, now = Date.now()) {
  const token = typeof session?.access_token === 'string' ? session.access_token.trim() : '';
  const expiresAt = Number(session?.expires_at);
  if (!token || !(expiresAt > 0)) return '';
  return expiresAt - now / 1000 > EXPIRY_MARGIN_SECONDS ? token : '';
}
