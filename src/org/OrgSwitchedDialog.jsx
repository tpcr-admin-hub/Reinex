import React from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog.jsx';
import { hasUnsavedChanges } from '@/lib/unsaved-changes.js';

/**
 * Blocks a tab after another tab switched to a different organisation. With unsaved typing the user
 * may go back and save first: this tab's requests still go to its own organisation (src/lib/active-org.js).
 */
export default function OrgSwitchedDialog({ open, onDismiss }) {
  const canSaveFirst = open && hasUnsavedChanges();

  return (
    <AlertDialog open={open}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>הארגון הוחלף, יש לרענן</AlertDialogTitle>
          <AlertDialogDescription>
            {canSaveFirst
              ? 'בלשונית אחרת נבחר ארגון אחר. יש כאן שינויים שלא נשמרו: אפשר לחזור ולשמור אותם בארגון הקודם, ואז לרענן.'
              : 'בלשונית אחרת נבחר ארגון אחר. אחרי הרענון יוצגו כאן הנתונים שלו.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {canSaveFirst ? (
            <AlertDialogCancel onClick={onDismiss}>חזרה לשמירה</AlertDialogCancel>
          ) : null}
          <AlertDialogAction autoFocus={!canSaveFirst} onClick={() => window.location.reload()}>רענון העמוד</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
