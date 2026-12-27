import React from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog.jsx';
import { buttonVariants } from '@/components/ui/helpers/buttonVariants';
import { clearUnsavedChanges } from '@/lib/unsaved-changes.js';

function openLoginTab() {
  const { origin, pathname, search } = window.location;
  window.open(`${origin}${pathname}${search}#/login`, '_blank', 'noopener');
}

function leaveWithoutSaving() {
  clearUnsavedChanges();
  window.location.reload();
}

/**
 * Shown over a form with unsaved typing whose session ended. Signing in from another tab reaches
 * this one (the auth client shares the session between tabs), and the dialog closes by itself.
 */
export default function SessionEndedDialog({ open }) {
  return (
    <AlertDialog open={open}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>החיבור למערכת הסתיים</AlertDialogTitle>
          <AlertDialogDescription>
            מה שהוקלד עדיין כאן, אבל לא נשמר. יש להתחבר בלשונית חדשה עם אותו חשבון, לחזור לכאן ולשמור.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction className={buttonVariants({ variant: 'outline' })} onClick={leaveWithoutSaving}>
            יציאה בלי שמירה
          </AlertDialogAction>
          <AlertDialogAction autoFocus onClick={openLoginTab}>התחברות בלשונית חדשה</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
