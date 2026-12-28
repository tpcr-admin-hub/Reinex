import { useState, useEffect, useCallback, useRef } from 'react';
import { useOrg } from '@/org/OrgContext';
import { authenticatedFetch } from '@/lib/api-client.js';
import { INITIAL_LOAD, viewLoad } from '@/lib/keyed-load.js';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { runCalendarLoad } from '../utils/calendarLoad.js';
import { getWeekRangeDateStrings } from '../utils/localDate.js';

const NO_ROWS = [];

/**
 * The rows of `loadKey` from an endpoint that returns a list (null: nothing to load). Rows of another key are never returned.
 * `refetch()` shows the spinner and reports a failure; `refetch({ silent: true })` is the calendar
 * refreshing itself (utils/calendarLoad.js). `error` is the Hebrew sentence, `loadError` the caught
 * error for "פירוט השגיאה".
 */
export function useCalendarRows({ loadKey, load, fallback }) {
  const [state, setState] = useState(INITIAL_LOAD);
  const latest = useLatestRequest();
  const waitingRef = useRef(false);

  const refetch = useCallback(async ({ silent = false } = {}) => {
    // A silent refresh must not take the place of a load the user is waiting for.
    if (!loadKey || (silent && waitingRef.current)) return;
    const isCurrent = latest.begin();
    if (!silent) waitingRef.current = true;
    await runCalendarLoad({
      loadKey,
      load,
      silent,
      setState,
      isCurrent,
      onError: (error) => console.error(fallback, error),
    });
    if (!silent && isCurrent()) waitingRef.current = false;
  }, [fallback, latest, load, loadKey]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const view = viewLoad(state, loadKey);
  return {
    rows: view.data || NO_ROWS,
    isLoading: Boolean(loadKey) && view.loading,
    error: view.failed ? fallback : null,
    loadError: view.error,
    refetch,
  };
}

function visibleRange(date, viewMode) {
  return viewMode === 'week' ? getWeekRangeDateStrings(date) : { start: date, end: date };
}

/**
 * Hook for fetching calendar instances
 */
export function useCalendarInstances(date, viewMode = 'day', instructorId = null) {
  const { activeOrgId } = useOrg();

  const load = useCallback(() => {
    const { start, end } = visibleRange(date, viewMode);
    return authenticatedFetch('calendar/instances', {
      params: {
        org_id: activeOrgId,
        ...(viewMode === 'week' ? { start_date: start, end_date: end } : { date }),
        ...(instructorId ? { instructor_id: instructorId } : {}),
      },
    });
  }, [activeOrgId, date, viewMode, instructorId]);

  const { rows, ...status } = useCalendarRows({
    loadKey: activeOrgId && date ? `${activeOrgId}:${viewMode}:${date}:${instructorId || ''}` : null,
    load,
    fallback: 'טעינת השיעורים נכשלה.',
  });
  return { instances: rows, ...status };
}

/**
 * Hook for fetching calendar instructors
 */
export function useCalendarInstructors(includeInactive = false) {
  const { activeOrgId } = useOrg();

  const load = useCallback(() => authenticatedFetch('calendar/instructors', {
    params: { org_id: activeOrgId, include_inactive: includeInactive },
  }), [activeOrgId, includeInactive]);

  const { rows, ...status } = useCalendarRows({
    loadKey: activeOrgId ? `${activeOrgId}:${includeInactive}` : null,
    load,
    fallback: 'טעינת המדריכים נכשלה.',
  });
  return { instructors: rows, ...status };
}

/**
 * Who from the waiting list can take a free place in the visible days: `{ slots, people }`, or null.
 * Only the office may read it (`enabled`).
 */
export function useOneOffOffers(date, viewMode, enabled) {
  const { activeOrgId } = useOrg();

  const load = useCallback(async () => {
    const { start, end } = visibleRange(date, viewMode);
    return [await authenticatedFetch('one-off-offers', { params: { org_id: activeOrgId, start_date: start, end_date: end } })];
  }, [activeOrgId, date, viewMode]);

  const { rows, ...status } = useCalendarRows({
    loadKey: enabled && activeOrgId && date ? `${activeOrgId}:${viewMode}:${date}` : null,
    load,
    fallback: 'טעינת ההצעות למפגש מזדמן נכשלה.',
  });
  return { offers: rows[0] || null, ...status };
}

/**
 * Hook for fetching instructor breaks for the visible date range
 */
export function useInstructorBreaks(date, viewMode = 'day') {
  const { activeOrgId } = useOrg();

  const load = useCallback(() => {
    const { start, end } = visibleRange(date, viewMode);
    return authenticatedFetch('instructor-breaks', {
      params: { org_id: activeOrgId, start_date: start, end_date: end },
    });
  }, [activeOrgId, date, viewMode]);

  const { rows, ...status } = useCalendarRows({
    loadKey: activeOrgId && date ? `${activeOrgId}:${viewMode}:${date}` : null,
    load,
    fallback: 'טעינת ההפסקות נכשלה.',
  });
  return { breaks: rows, ...status };
}
