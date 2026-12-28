/**
 * When the open calendar loads itself again without being asked (docs/project-rules/60, "The open
 * calendar refreshes itself"). No React and no `@/` aliases, so `node:test` can import it.
 */
export const CALENDAR_REFRESH_INTERVAL_MS = 60 * 1000;

/** Switching tabs back and forth does not load again within this time. */
export const CALENDAR_RETURN_REFRESH_GAP_MS = 5 * 1000;

/**
 * @param {{
 *   visible: boolean, the browser tab is on screen
 *   busy: boolean, a dialog, a drag, typing nobody saved or a load is in progress
 *   returned?: boolean, the tab has just become visible again
 *   lastRefreshAt: number, when the data was last asked for (ms)
 *   now: number,
 * }} state
 */
export function shouldRefreshCalendar({ visible, busy, returned = false, lastRefreshAt, now }) {
  if (!visible || busy) return false;
  const elapsed = now - lastRefreshAt;
  // The computer's clock moved back: load rather than wait for it to catch up.
  if (elapsed < 0) return true;
  return elapsed >= (returned ? CALENDAR_RETURN_REFRESH_GAP_MS : CALENDAR_REFRESH_INTERVAL_MS);
}
