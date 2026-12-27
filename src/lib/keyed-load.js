/**
 * The state of one load that belongs to a key (a month, a client, an employee).
 *
 * A screen reads it through `viewLoad(state, key)` with the key it shows now, so data of another key
 * is never shown under the current title, and a failed load is "unknown", not empty or zero.
 * In a component use `useKeyedLoad` (src/hooks/useKeyedLoad.js).
 */
export const INITIAL_LOAD = Object.freeze({ key: null, status: 'idle', data: null, error: null });

/** A reload of the same key keeps its data on screen; another key starts with nothing. */
export function startLoad(state, key) {
  return { key, status: 'loading', data: state.key === key ? state.data : null, error: null };
}

export function finishLoad(key, data) {
  return { key, status: 'ready', data: data ?? null, error: null };
}

/** After a failed reload the old data may no longer be true, so it leaves the screen. */
export function failLoad(key, error) {
  return { key, status: 'failed', data: null, error };
}

/**
 * What the screen may show for `key`.
 * - `data`: only this key's data.
 * - `loading`: this key's answer is not in yet (the first render after a key change included).
 * - `ready`: the data is this key's and nothing newer is on its way, so it may be printed.
 */
export function viewLoad(state, key) {
  if (state.key !== key || state.status === 'idle') {
    return { data: null, loading: true, ready: false, failed: false, error: null };
  }
  return {
    data: state.data,
    loading: state.status === 'loading',
    ready: state.status === 'ready' && state.data !== null,
    failed: state.status === 'failed',
    error: state.error,
  };
}
