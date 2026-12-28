/**
 * What to do when the auth client reports a new session (or none).
 *
 * 'hold' keeps the screen and its typing after the session ended by itself (expiry, sign-out in
 * another tab), so the user can sign in again and save. Without unsaved typing, and after the user
 * pressed "התנתקות", the change applies at once. A held screen is given back only to the same user.
 */
export function nextSessionStep({ current, next, held, signingOut, hasUnsavedChanges }) {
  if (!next) {
    return current && !signingOut && (held || hasUnsavedChanges) ? 'hold' : 'apply';
  }
  return held && next.user?.id !== current?.user?.id ? 'hold' : 'apply';
}
