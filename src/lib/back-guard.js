import { hasUnsavedChanges } from './unsaved-changes.js';

/**
 * The browser's (or the phone's) back button while a form holds unsaved typing: the page stays, and
 * the question set with `onAsk` is called with `leave`, which goes back as the user first meant.
 * Installed in main.jsx before the router mounts, so it hears the event first: the router would
 * replace the page. The router numbers its history entries in `history.state.idx`; a move that
 * cannot be measured is let through. `noteEntry()` is called after every navigation.
 */
export function createBackGuard(target) {
  const entryIndex = () => target.history.state?.idx;
  let current = entryIndex();
  let ask = null;
  let expected = null; // 'undo' while the guard returns to the page, 'leave' after the user confirmed

  const onPopState = (event) => {
    if (expected === 'undo') {
      expected = null;
      event.stopImmediatePropagation();
      return;
    }
    if (expected === 'leave' || !ask || !hasUnsavedChanges()) {
      expected = null;
      return;
    }
    const move = entryIndex() - current;
    if (!move) return; // also NaN
    event.stopImmediatePropagation();
    expected = 'undo';
    target.history.go(-move);
    ask(() => {
      expected = 'leave';
      target.history.go(move);
    });
  };

  target.addEventListener('popstate', onPopState);
  return {
    noteEntry() { current = entryIndex(); },
    onAsk(question) { ask = question; },
  };
}

let appGuard = null;

export function installBackGuard() {
  if (!appGuard) appGuard = createBackGuard(window);
}

export const noteHistoryEntry = () => appGuard?.noteEntry();
export const setBackQuestion = (question) => appGuard?.onAsk(question);
