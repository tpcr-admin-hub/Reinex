import { useCallback, useState } from 'react';
import ConfirmDialog from '@/components/ui/ConfirmDialog.jsx';
import { hasUnsavedChanges } from '@/lib/unsaved-changes.js';

/**
 * Asks before an action that leaves the page (a menu link, sign-out) drops unsaved typing.
 * `confirmLeave(action)` runs the action at once when nothing is unsaved. It returns whether it asked.
 */
export function useLeaveGuard() {
  const [pending, setPending] = useState(null);

  const confirmLeave = useCallback((action) => {
    if (!hasUnsavedChanges()) {
      action();
      return false;
    }
    setPending(() => action);
    return true;
  }, []);

  const leaveDialog = (
    <ConfirmDialog
      open={Boolean(pending)}
      onOpenChange={(open) => { if (!open) setPending(null); }}
      title="לצאת בלי לשמור?"
      description="השינויים שלא נשמרו יימחקו."
      cancelLabel="המשך עריכה"
      confirmLabel="יציאה בלי שמירה"
      onConfirm={() => {
        setPending(null);
        pending?.();
      }}
    />
  );

  return { confirmLeave, leaveDialog };
}
