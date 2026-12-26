import { useState } from 'react';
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
import { isRecordDateKey, todayKey } from '@/lib/local-time.js';
import { leavingSummary } from '@/features/clients/utils/leaving-summary.js';

/**
 * A client leaves the farm from a date. `onLeave(date)` saves it and resolves to the status change of
 * the answer; `onDone(statusChange)` runs after it. The first date is the first day the client does not come.
 */
export default function LeaveClientDialog({ open, onOpenChange, name, onLeave, onDone }) {
  const [fromDate, setFromDate] = useState(() => todayKey());
  const [isSaving, setIsSaving] = useState(false);

  const close = () => {
    if (isSaving) return;
    setFromDate(todayKey());
    onOpenChange(false);
  };

  const confirm = async () => {
    if (isSaving || !isRecordDateKey(fromDate)) return;
    setIsSaving(true);
    try {
      const change = await onLeave(fromDate);
      toast.success(leavingSummary(change));
      setFromDate(todayKey());
      onOpenChange(false);
      await onDone?.(change || null);
    } catch (error) {
      toast.apiError(error, { action: 'עזיבת לקוח/ה', fallback: 'רישום העזיבה נכשל.' });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <AlertDialogContent className="max-w-md text-start">
        <AlertDialogHeader>
          <AlertDialogTitle>עזיבה של {name}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div>
              מהתאריך הזה והלאה:
              <ul className="mt-1 list-disc space-y-0.5 ps-5">
                <li>מפגשים מתוכננים יוסרו מהיומן</li>
                <li>המקום הקבוע בתבנית השבועית יתפנה</li>
              </ul>
              <p className="mt-2">רשומות ההמתנה ייסגרו עכשיו. מפגשים שהתקיימו, תשלומים ומסמכים נשארים.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-1 py-2">
          <Label htmlFor="leave-from" className="text-xs text-slate-600">היום הראשון בלי מפגשים</Label>
          <Input
            id="leave-from"
            type="date"
            className="max-w-48"
            value={fromDate}
            onChange={(event) => setFromDate(event.target.value)}
            disabled={isSaving}
          />
          {isRecordDateKey(fromDate) && fromDate < todayKey() ? (
            <p className="text-xs text-amber-700">התאריך עבר: גם מפגשים שעברו ולא סומנו יוסרו.</p>
          ) : null}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isSaving}>ביטול</AlertDialogCancel>
          <Button onClick={confirm} disabled={isSaving || !isRecordDateKey(fromDate)} variant="destructive">
            {isSaving ? <><Loader2 className="ms-2 h-4 w-4 animate-spin" />שומרים...</> : 'רישום העזיבה'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
