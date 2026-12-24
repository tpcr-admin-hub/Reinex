/**
 * Keeps only the newest of several overlapping requests.
 *
 *   const latest = createLatestOnly();
 *   const isCurrent = latest.begin();
 *   const data = await load();
 *   if (!isCurrent()) return; // a newer request started, or the screen closed
 *
 * In a component use `useLatestRequest` (src/hooks/useLatestRequest.js).
 */
export function createLatestOnly() {
  let current = 0;
  return {
    begin() {
      current += 1;
      const mine = current;
      return () => mine === current;
    },
    cancel() {
      current += 1;
    },
  };
}
