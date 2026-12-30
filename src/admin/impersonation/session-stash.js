/** What this tab keeps about a support session: who is signed in, for which org, and the admin's own session. */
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

/**
 * A support session opened for one org shows only that org, also when the user belongs to others: the
 * session's record and its banner name one org. Opened from the user's page it names none and shows all.
 */
export function organizationsInSession(organizations, stash = readStash()) {
  if (!stash?.targetOrgId) return organizations;
  return organizations.filter((org) => org.id === stash.targetOrgId);
}
