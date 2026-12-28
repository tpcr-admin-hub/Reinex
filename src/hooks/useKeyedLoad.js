import { useCallback, useEffect, useState } from 'react';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { failLoad, finishLoad, INITIAL_LOAD, startLoad, viewLoad } from '@/lib/keyed-load.js';

/**
 * Loads the data of `loadKey` and loads again when the key, `load` or `reloadToken` changes.
 *
 *   const payroll = useKeyedLoad({ loadKey: `${orgId}:${month}`, load, enabled });
 *   payroll.data / .loading / .ready / .failed / .error, payroll.reload()
 *
 * `load` is a stable callback (useCallback) that returns the data or throws. Only the newest answer
 * counts, and data of another key is never returned (src/lib/keyed-load.js).
 */
export function useKeyedLoad({ loadKey, load, enabled = true, reloadToken = 0 }) {
  const [state, setState] = useState(INITIAL_LOAD);
  const latest = useLatestRequest();

  const reload = useCallback(async () => {
    const isCurrent = latest.begin();
    if (!enabled) {
      setState(INITIAL_LOAD);
      return;
    }
    setState((current) => startLoad(current, loadKey));
    try {
      const data = await load();
      if (isCurrent()) setState(finishLoad(loadKey, data));
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load', loadKey, error);
      setState(failLoad(loadKey, error));
    }
  }, [enabled, latest, load, loadKey]);

  useEffect(() => {
    void reload();
  }, [reload, reloadToken]);

  const view = viewLoad(state, loadKey);
  return { ...view, loading: enabled && view.loading, reload };
}
