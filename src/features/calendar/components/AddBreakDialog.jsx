import { useState, useEffect, useCallback } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { useOrg } from '@/org/OrgContext';
import { authenticatedFetch } from '@/lib/api-client.js';
import { localDateTimeToUtc, localTime } from '@/lib/local-time.js';
import { toast } from '@/lib/toast.jsx';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';
import { BREAK_TYPE_OPTIONS, breakOverLessonsText } from '../utils/breakOptions.js';
import { BreakDurationField } from './BreakDurationField.jsx';

function getDefaultTimeString() {
  const [hours, minutes] = localTime(new Date()).split(':');
  return `${hours}:${String(Math.floor(Number(minutes) / 15) * 15).padStart(2, '0')}`;
}

export default function AddBreakDialog({ open, onClose, onSuccess, instructors = [], defaultDate = '' }) {
  const { activeOrgId } = useOrg();
  const [instructorId, setInstructorId] = useState('');
  const [date, setDate] = useState(defaultDate || '');
  const [startTime, setStartTime] = useState(getDefaultTimeString());
  const [durationMinutes, setDurationMinutes] = useState('30');
  const [breakType, setBreakType] = useState('break');
  const [note, setNote] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Reset when dialog opens
  useEffect(() => {
    if (open) {
      setInstructorId('');
      setDate(defaultDate || '');
      setStartTime(getDefaultTimeString());
      setDurationMinutes('30');
      setBreakType('break');
      setNote('');
    }
  }, [open, defaultDate]);

  const handleSubmit = useCallback(async (e) => {
    e.preventDefault();

    if (!instructorId) {
      toast.error('יש לבחור מדריך/ה.');
      return;
    }
    if (!date) {
      toast.error('יש לבחור תאריך.');
      return;
    }
    if (!startTime) {
      toast.error('יש לבחור שעת התחלה.');
      return;
    }
    const durationNum = Number(durationMinutes);
    if (!Number.isFinite(durationNum) || durationNum < 1) {
      toast.error('יש להזין משך תקין (דקות).');
      return;
    }

    const datetimeStart = localDateTimeToUtc(date, startTime);

    setIsSubmitting(true);
    try {
      const saved = await authenticatedFetch('instructor-breaks', {
        method: 'POST',
        body: {
          org_id: activeOrgId,
          instructor_employee_id: instructorId,
          datetime_start: datetimeStart,
          duration_minutes: durationNum,
          break_type: breakType,
          note: note.trim() || null,
        },
      });

      const overLessons = breakOverLessonsText(saved);
      if (overLessons) toast.warning(overLessons, { duration: 10000 });
      else toast.success('ההפסקה נוספה בהצלחה.');
      onSuccess?.();
      onClose?.();
    } catch (err) {
      toast.apiError(err, { fallback: 'הוספת ההפסקה נכשלה.' });
    } finally {
      setIsSubmitting(false);
    }
  }, [activeOrgId, instructorId, date, startTime, durationMinutes, breakType, note, onSuccess, onClose]);

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: open && Boolean(instructorId || note.trim()),
    busy: isSubmitting,
    onClose,
  });

  const activeInstructors = (instructors || []).filter((i) => i.is_active !== false);

  return (
    <>
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) requestClose(); }}>
      <DialogContent className="max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>הוספת הפסקה</DialogTitle>
          <DialogDescription>
            הזמן מסומן ביומן כתפוס. מי שיקבע בו שיעור יקבל אזהרה.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Instructor */}
          <div className="space-y-1.5">
            <Label htmlFor="break-instructor">מדריך/ה *</Label>
            <Select value={instructorId} onValueChange={setInstructorId}>
              <SelectTrigger id="break-instructor">
                <SelectValue placeholder="בחירת מדריך/ה" />
              </SelectTrigger>
              <SelectContent>
                {activeInstructors.map((instructor) => (
                  <SelectItem key={instructor.id} value={String(instructor.id)}>
                    {instructor.full_name || instructor.first_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Date */}
          <div className="space-y-1.5">
            <Label htmlFor="break-date">תאריך *</Label>
            <Input
              id="break-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
          </div>

          {/* Start time + Duration */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="break-start-time">שעת התחלה *</Label>
              <Input
                id="break-start-time"
                type="time"
                step="900"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                required
              />
            </div>
            <BreakDurationField id="break-duration" value={durationMinutes} onChange={setDurationMinutes} />
          </div>

          {/* Break type */}
          <div className="space-y-1.5">
            <Label htmlFor="break-type">סוג הפסקה</Label>
            <Select value={breakType} onValueChange={setBreakType}>
              <SelectTrigger id="break-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BREAK_TYPE_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Note */}
          <div className="space-y-1.5">
            <Label htmlFor="break-note">הערה (אופציונלי)</Label>
            <Textarea
              id="break-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="למשל: ישיבת צוות שבועית"
              rows={2}
            />
          </div>

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={requestClose} disabled={isSubmitting}>
              ביטול
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? 'שמירה...' : 'הוספת הפסקה'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {discardDialog}
    </>
  );
}
