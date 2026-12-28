import React, { useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from '@/lib/toast.jsx';
import { formatStudentName } from '@/features/students/utils/name-utils.js';
import { studentSaveErrorMessage } from '@/features/students/utils/student-update.js';
import { validateSuspensionDates } from '@/features/students/utils/student-status.js';
import { changeStudentStatus, updateStudentFromForm } from '@/features/students/api/students.js';
import { startedLessonsNote } from '@/features/clients/utils/leaving-summary.js';
import { todayKey } from '@/lib/local-time.js';

/**
 * Suspends a student from a date, with an optional return date. One call: the server writes the
 * dated status and removes the scheduled lessons of the suspension that were not documented
 * (a lesson with a report, a mark or a line sent to a fund stays, and so does one of today that already started). The student stays in their
 * templates; lesson generation skips them while they are suspended.
 *
 * `onSuccess(statusChange)` gets what the change did to the calendar, or null when only the edit
 * form's other fields were saved. `studentUpdatePayload` is the edit form's payload when the suspension started there.
 */
export default function SuspendStudentDialog({
  open,
  onOpenChange,
  student,
  orgId,
  session,
  onSuccess,
  studentUpdatePayload = null,
}) {
  const [fromDate, setFromDate] = useState(() => todayKey());
  const [returnDate, setReturnDate] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);

  if (!student) return null;

  const datesError = validateSuspensionDates({ fromDate, returnDate });
  const startsInPast = Boolean(fromDate) && fromDate < todayKey();

  const reset = () => {
    setFromDate(todayKey());
    setReturnDate('');
  };

  const handleConfirm = async () => {
    if (!orgId || isProcessing) return;
    if (datesError) {
      toast.error(datesError);
      return;
    }

    setIsProcessing(true);
    let detailsSaved = false;
    try {
      // From the edit form: save its other changes first, without the status (the status goes
      // through the dated change below).
      if (studentUpdatePayload && typeof studentUpdatePayload === 'object') {
        await updateStudentFromForm(studentUpdatePayload, {
          orgId,
          session,
          withoutStatus: true,
        });
        detailsSaved = true;
      }

      const result = await changeStudentStatus(student, {
        isActive: false,
        effectiveDate: fromDate,
        returnDate,
      }, { orgId, session });

      const removed = Number(result?.status_change?.removed_participant_count || 0);
      const done = removed > 0
        ? `ההשהיה נרשמה ו-${removed} שיעורים הוסרו מהיומן`
        : 'ההשהיה נרשמה';
      toast.success(`${done}${startedLessonsNote(result?.status_change)}`);

      reset();
      onOpenChange(false);
      onSuccess?.(result?.status_change || null);
    } catch (error) {
      console.error('Failed to suspend student', error);
      if (detailsSaved) {
        // The form was opened with a version that is now old: close it and show the saved student.
        toast.apiError(error, { action: 'השהיית תלמיד', fallback: 'הפרטים נשמרו, אבל ההשהיה נכשלה. אפשר להשהות שוב מכרטיס התלמיד.' });
        reset();
        onOpenChange(false);
        onSuccess?.(null);
      } else {
        toast.apiError(error, { action: 'השהיית תלמיד', message: studentSaveErrorMessage(error), fallback: 'השהיית התלמיד נכשלה.' });
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleClose = () => {
    if (!isProcessing) {
      reset();
      onOpenChange(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={handleClose}>
      <AlertDialogContent className="text-start max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>השהיית תלמיד</AlertDialogTitle>
          <AlertDialogDescription>
            שיעורים מתוכננים של <strong>{formatStudentName(student)}</strong> בתקופת ההשהיה יוסרו מהיומן.
            שיעור שתועד או שכבר התחיל היום נשאר. התלמיד נשאר בשיעורים הקבועים.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="grid grid-cols-2 gap-3 py-2">
          <div className="space-y-1">
            <Label htmlFor="suspend-from" className="text-xs text-slate-600">מתאריך</Label>
            <Input
              id="suspend-from"
              type="date"
              value={fromDate}
              onChange={(event) => setFromDate(event.target.value)}
              disabled={isProcessing}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="suspend-return" className="text-xs text-slate-600">חוזר בתאריך (לא חובה)</Label>
            <Input
              id="suspend-return"
              type="date"
              value={returnDate}
              min={fromDate || undefined}
              onChange={(event) => setReturnDate(event.target.value)}
              disabled={isProcessing}
            />
          </div>
          {datesError && fromDate ? (
            <p className="col-span-2 text-xs text-red-600">{datesError}</p>
          ) : null}
          {startsInPast ? (
            <p className="col-span-2 text-xs text-amber-700">
              התאריך עבר: גם שיעורים שעברו ולא תועדו יוסרו.
            </p>
          ) : null}
        </div>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={isProcessing}>ביטול</AlertDialogCancel>
          <Button
            onClick={handleConfirm}
            disabled={isProcessing || Boolean(datesError)}
            className="bg-amber-600 hover:bg-amber-700 text-white"
          >
            {isProcessing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin ms-2" />
                שומרים...
              </>
            ) : (
              'השהיית התלמיד'
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
