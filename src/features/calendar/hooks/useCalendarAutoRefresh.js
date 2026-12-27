import { useEffect, useRef } from 'react';
import { hasUnsavedChanges } from '@/lib/unsaved-changes.js';
import { shouldRefreshCalendar } from '../utils/calendarRefresh.js';

const CHECK_EVERY_MS = 15 * 1000;

// Anything open over the page (also a dialog of another feature, such as the session report) and any
// drag in the grid. Read from the page itself, so a new dialog is covered without registering here.
const INTERACTION_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '.fc-event-dragging',
  '.fc-event-resizing',
  '.fc-event-mirror',
].join(',');

/**
 * Calls `onRefresh` when the open calendar should load itself again: the tab returned, or a minute
 * passed (utils/calendarRefresh.js decides). `loadedAt` changes with every load the page asked for,
 * so a load after a save also restarts the minute. Stops when the page unmounts.
 */
export function useCalendarAutoRefresh({ onRefresh, isLoading, loadedAt }) {
  const latest = useRef({ onRefresh, isLoading });
  latest.current = { onRefresh, isLoading };
  const lastRefreshAtRef = useRef(Date.now());

  useEffect(() => {
    lastRefreshAtRef.current = Date.now();
  }, [loadedAt]);

  useEffect(() => {
    function check(returned) {
      const now = Date.now();
      const busy = latest.current.isLoading
        || hasUnsavedChanges()
        || Boolean(document.querySelector(INTERACTION_SELECTOR));
      const visible = document.visibilityState === 'visible';
      if (!shouldRefreshCalendar({ visible, busy, returned, lastRefreshAt: lastRefreshAtRef.current, now })) return;
      lastRefreshAtRef.current = now;
      latest.current.onRefresh();
    }

    const timer = window.setInterval(() => check(false), CHECK_EVERY_MS);
    const handleVisibilityChange = () => check(true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);
}
