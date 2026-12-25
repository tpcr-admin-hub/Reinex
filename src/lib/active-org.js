/**
 * The organisation this tab works in. It is kept in memory, so a request always goes to the org
 * shown on this screen, and saved in localStorage as the starting point of the next load.
 * localStorage is shared by all tabs: when another tab switches org, `isOtherOrgChosen` is true.
 */
const ACTIVE_ORG_STORAGE_KEY = 'active_org_id';

let tabOrgId = '';

export function readStoredOrgId() {
  try {
    return globalThis.localStorage?.getItem(ACTIVE_ORG_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/** The org for `x-org-id`. */
export function getActiveOrgId() {
  return tabOrgId || readStoredOrgId();
}

export function setActiveOrgId(orgId) {
  tabOrgId = orgId || '';
  try {
    if (tabOrgId) globalThis.localStorage?.setItem(ACTIVE_ORG_STORAGE_KEY, tabOrgId);
    else globalThis.localStorage?.removeItem(ACTIVE_ORG_STORAGE_KEY);
  } catch {
    // Storage can be blocked; the tab still works with the org in memory.
  }
}

/** Forgets this tab's org (sign-out). The saved one stays as the next starting point. */
export function forgetTabOrg() {
  tabOrgId = '';
}

/** True when another tab chose a different org than the one on this screen. */
export function isOtherOrgChosen() {
  const stored = readStoredOrgId();
  return Boolean(tabOrgId && stored && stored !== tabOrgId);
}

/** Calls `listener(isOtherOrgChosen())` whenever another tab changes the saved org. */
export function watchOtherTabsOrg(listener) {
  const onStorage = (event) => {
    if (event.key === ACTIVE_ORG_STORAGE_KEY) listener(isOtherOrgChosen());
  };
  globalThis.addEventListener('storage', onStorage);
  return () => globalThis.removeEventListener('storage', onStorage);
}
