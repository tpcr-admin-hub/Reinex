import { useCallback, useEffect, useRef, useState } from 'react';
import { isVersionConflict } from '../utils/lessonMoveRequest.js';

export function useVersionConflictResolver({ fetchLatestValue, clearError, scopeKey = '' }) {
  const [conflictState, setConflictState] = useState(null);
  const [isResolvingConflict, setIsResolvingConflict] = useState(false);
  const scopeVersionRef = useRef(0);

  const clearConflict = useCallback(() => {
    setConflictState(null);
  }, []);

  useEffect(() => {
    scopeVersionRef.current += 1;
    setConflictState(null);
    setIsResolvingConflict(false);
  }, [scopeKey]);

  const handleVersionConflict = useCallback(async (error, adapter, payload) => {
    if (!isVersionConflict(error) || !adapter || typeof fetchLatestValue !== 'function') {
      return false;
    }

    const scopeVersion = scopeVersionRef.current;
    let latestValue;
    try {
      latestValue = await fetchLatestValue();
    } catch (loadError) {
      // Without the current lesson there is nothing to compare: the caller shows the conflict itself.
      console.error('Failed to load the current version after a conflict:', loadError);
      return false;
    }
    if (scopeVersion !== scopeVersionRef.current) {
      return false;
    }
    const nextConflictState = adapter.buildConflictState({ payload, latestValue, error });

    setConflictState({
      ...nextConflictState,
      adapter,
      payload,
      latestValue,
    });
    clearError?.();
    return true;
  }, [clearError, fetchLatestValue]);

  const applyConflictOverride = useCallback(async ({ onUnhandledError } = {}) => {
    if (!conflictState?.adapter?.retry) return false;

    const scopeVersion = scopeVersionRef.current;
    setIsResolvingConflict(true);
    clearError?.();

    try {
      await conflictState.adapter.retry({
        latestValue: conflictState.latestValue,
        payload: conflictState.payload,
        conflictState,
      });
      if (scopeVersion !== scopeVersionRef.current) {
        return false;
      }
      setConflictState(null);
      return true;
    } catch (error) {
      if (isVersionConflict(error)) {
        if (scopeVersion !== scopeVersionRef.current) {
          return false;
        }
        let latestValue;
        try {
          latestValue = await fetchLatestValue();
        } catch (loadError) {
          console.error('Failed to load the current version after a conflict:', loadError);
          if (scopeVersion === scopeVersionRef.current) onUnhandledError?.(error);
          return false;
        }
        if (scopeVersion !== scopeVersionRef.current) {
          return false;
        }
        const nextConflictState = conflictState.adapter.buildConflictState({
          payload: conflictState.payload,
          latestValue,
          error,
        });
        setConflictState({
          ...nextConflictState,
          adapter: conflictState.adapter,
          payload: conflictState.payload,
          latestValue,
        });
        return false;
      }

      if (scopeVersion !== scopeVersionRef.current) {
        return false;
      }
      onUnhandledError?.(error);
      return false;
    } finally {
      if (scopeVersion === scopeVersionRef.current) {
        setIsResolvingConflict(false);
      }
    }
  }, [clearError, conflictState, fetchLatestValue]);

  return {
    conflictState,
    isResolvingConflict,
    handleVersionConflict,
    applyConflictOverride,
    clearConflict,
  };
}

/*
Helper boundary notes:
- Keep in this helper: generic OCC handling only. Detect the version-conflict response,
  load the latest server value, keep conflict UI state, and run the selected override retry.
- Keep in each action function: action-specific request bodies, user-facing labels,
  action-specific diff summaries, and the exact retry implementation for that mutation.
- Do not push mutation-specific branching into this helper. Attendance, lesson edits,
  cancellations, and report-status updates have different payloads and different
  "meaningful differences", so the helper should orchestrate them, not define them.
*/
