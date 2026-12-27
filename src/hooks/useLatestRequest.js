import { useEffect, useRef } from 'react';
import { createLatestOnly } from '@/lib/latest-only.js';

/**
 * One "latest only" guard per component: `const latest = useLatestRequest()`, then
 * `const isCurrent = latest.begin()` before a load and `if (!isCurrent()) return` after each await.
 * Unmounting makes every pending request stale.
 */
export function useLatestRequest() {
  const ref = useRef(null);
  if (!ref.current) ref.current = createLatestOnly();
  useEffect(() => {
    const latest = ref.current;
    return () => latest.cancel();
  }, []);
  return ref.current;
}
