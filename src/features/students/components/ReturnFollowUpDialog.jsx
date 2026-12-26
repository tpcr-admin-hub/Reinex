import React from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { formatDateKey } from '@/lib/date-key-format.js';
import { describeReturnFollowUp } from '@/features/students/utils/return-follow-up.js';

/**
 * After a student returned from a suspension: the regular lessons that did not come back to the
 * calendar, and why. It opens only when `statusChange` (of the student save) holds such lessons.
 * The dates open the calendar in a new tab, so the list stays while another time is chosen.
 */
export default function ReturnFollowUpDialog({ statusChange, onClose }) {
  const groups = describeReturnFollowUp(statusChange);
  return (
    <Dialog open={groups.length > 0} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        className="sm:max-w-lg"
        footer={<Button type="button" variant="outline" onClick={onClose}>סגירה</Button>}
      >
        <DialogHeader>
          <DialogTitle>שיעורים קבועים שלא חזרו ליומן</DialogTitle>
          <DialogDescription>התלמיד פעיל. לשיעורים האלה צריך למצוא זמן אחר, לשבץ מחדש או להשלים אותם ביומן.</DialogDescription>
        </DialogHeader>
        <ul className="space-y-2" data-testid="return-follow-up">
          {groups.map((group) => (
            <li key={group.key} className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-sm">
              <p className="font-medium text-slate-900">{group.title}</p>
              <p className="text-slate-600">{group.reason}</p>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                {group.dates.map(({ date, to }) => (
                  <Link
                    key={to}
                    to={to}
                    target="_blank"
                    rel="noopener"
                    aria-label={`פתיחת היומן בתאריך ${formatDateKey(date)}`}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {formatDateKey(date)}
                  </Link>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
