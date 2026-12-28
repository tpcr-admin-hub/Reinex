/**
 * `previous` while `next` holds the same content, else `next`. An effect that depends on the result runs
 * again only when the content changed: an object written inline is a new one on every render, and an
 * effect that loads data by it would load without end.
 */
export function sameIfEqual(previous, next) {
  return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}
