import { useCallback, useSyncExternalStore } from 'react';

/** Below this width the calendar grids scroll sideways and the page scrolls as a whole. */
export const NARROW_SCREEN_QUERY = '(max-width: 1023px)';

/** Whether the CSS media query matches now; the component renders again when that changes. */
export function useMediaQuery(query) {
  const subscribe = useCallback((onChange) => {
    const list = window.matchMedia(query);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}
