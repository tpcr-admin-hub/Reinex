import { failLoad, finishLoad, startLoad } from '../../../lib/keyed-load.js';

/**
 * One load of the calendar on top of src/lib/keyed-load.js. A silent load (the calendar refreshing
 * itself) shows no spinner, and when it fails the last good data stays on screen; a load the user
 * waits for reports its failure.
 *
 * `setState` receives updater functions; `isCurrent` is false once a newer load started.
 */
export async function runCalendarLoad({ loadKey, load, silent = false, setState, isCurrent, onError = () => {} }) {
  if (!silent) setState((current) => startLoad(current, loadKey));
  try {
    const rows = await load();
    if (isCurrent()) setState(() => finishLoad(loadKey, Array.isArray(rows) ? rows : []));
  } catch (error) {
    if (!isCurrent()) return;
    onError(error);
    if (!silent) setState(() => failLoad(loadKey, error));
  }
}
