import { useCallback, useEffect, useId, useState } from 'react';
import ConfirmDialog from '@/components/ui/ConfirmDialog.jsx';
import { setUnsavedChanges } from '@/lib/unsaved-changes.js';

/**
 * Asks before a form with unsaved typing closes.
 *
 *   const { requestClose, discardDialog } = useDiscardGuard({ isDirty, busy: saving, onClose });
 *   <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>…</Dialog>
 *   {discardDialog}
 *
 * Every way out (X, Esc, a click outside, "ביטול") calls `requestClose`; a successful save calls
 * `onClose` itself. While `busy` the form does not close.
 */
export function useDiscardGuard({
  isDirty,
  busy = false,
  onClose,
  title = 'לסגור בלי לשמור?',
  description = 'השינויים שלא נשמרו יימחקו.',
}) {
  const formKey = useId();
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    setUnsavedChanges(formKey, Boolean(isDirty));
    return () => setUnsavedChanges(formKey, false);
  }, [formKey, isDirty]);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (isDirty) setAsking(true);
    else onClose();
  }, [busy, isDirty, onClose]);

  const discardDialog = (
    <ConfirmDialog
      open={asking}
      onOpenChange={setAsking}
      title={title}
      description={description}
      cancelLabel="המשך עריכה"
      confirmLabel="סגירה בלי שמירה"
      onConfirm={() => {
        setAsking(false);
        onClose();
      }}
    />
  );

  return { requestClose, discardDialog };
}
