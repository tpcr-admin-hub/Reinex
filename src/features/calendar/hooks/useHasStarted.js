import { useEffect, useState } from 'react';

// setTimeout holds at most 2^31 ms; a lesson that is further away is not waited for.
const LONGEST_WAIT_MS = 24 * 60 * 60 * 1000;

/** Whether `startsAt` has passed. Turns true by itself when the time comes, while the screen is open. */
export function useHasStarted(startsAt) {
  const [, setTick] = useState(0);
  const wait = startsAt ? new Date(startsAt).getTime() - Date.now() : NaN;
  useEffect(() => {
    const left = startsAt ? new Date(startsAt).getTime() - Date.now() : NaN;
    if (!(left > 0 && left < LONGEST_WAIT_MS)) return undefined;
    const timer = setTimeout(() => setTick((tick) => tick + 1), left + 50);
    return () => clearTimeout(timer);
  }, [startsAt]);
  return wait <= 0;
}
