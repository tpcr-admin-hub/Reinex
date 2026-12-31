import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { authenticatedFetch } from '@/lib/api-client.js';
import { formatDateKey } from '@/lib/date-key-format.js';
import { useOrg } from '@/org/OrgContext.jsx';
import { batchLessonsToCreate, createKey, describeReturnFollowUp, readCreatedLessons } from '@/features/students/utils/return-follow-up.js';

/**
 * After a student returned from a suspension: the regular lessons that did not come back to the
 * calendar, and why. It opens only when `statusChange` (of the student save) holds such lessons.
 * Lessons that were never created are chosen and added from here (`onCreated` runs after that); the
 * dates open the calendar in a new tab, so the list stays while another time is chosen.
 */
export default function ReturnFollowUpDialog({ statusChange, onClose, onCreated }) {
  const { activeOrgId } = useOrg();
  const groups = useMemo(() => describeReturnFollowUp(statusChange), [statusChange]);
  const creatable = useMemo(() => groups.flatMap((group) => group.dates.map((row) => row.create).filter(Boolean)), [groups]);
  const [chosen, setChosen] = useState(() => new Set());
  const [done, setDone] = useState(() => new Set());
  const [failed, setFailed] = useState(() => new Map());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setChosen(new Set(creatable.map(createKey)));
    setDone(new Set());
    setFailed(new Map());
  }, [creatable]);

  const toggle = (key, checked) => setChosen((current) => {
    const next = new Set(current);
    if (checked) next.add(key);
    else next.delete(key);
    return next;
  });

  const items = creatable.filter((item) => chosen.has(createKey(item)) && !done.has(createKey(item)));
  const waiting = creatable.some((item) => !done.has(createKey(item)));

  async function handleCreate() {
    setSaving(true);
    let added = 0;
    try {
      for (const batch of batchLessonsToCreate(items)) {
        const payload = await authenticatedFetch('calendar/generate', {
          method: 'POST',
          body: { org_id: activeOrgId, dry_run: false, retry_items: batch },
        });
        const result = readCreatedLessons(batch, payload);
        added += result.done.length;
        setDone((current) => new Set([...current, ...result.done]));
        setFailed((current) => new Map([...[...current].filter(([key]) => !result.done.includes(key)), ...result.failed]));
      }
    } catch (error) {
      toast.apiError(error, { action: 'הוספת שיעורים ליומן', fallback: 'הוספת השיעורים ליומן נכשלה.' });
    } finally {
      setSaving(false);
    }
    if (added > 0) {
      toast.success(added === 1 ? 'השיעור נוסף ליומן.' : `${added} שיעורים נוספו ליומן.`);
      onCreated?.();
    }
  }

  return (
    <Dialog open={groups.length > 0} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent
        className="sm:max-w-lg"
        footer={(
          <div className="flex flex-wrap gap-2">
            {waiting ? (
              <Button type="button" onClick={handleCreate} disabled={saving || items.length === 0}>
                {saving ? <Loader2 className="me-2 h-4 w-4 animate-spin" /> : null}
                {{ 0: 'הוספה ליומן', 1: 'הוספת שיעור אחד ליומן' }[items.length] || `הוספת ${items.length} שיעורים ליומן`}
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>סגירה</Button>
          </div>
        )}
      >
        <DialogHeader>
          <DialogTitle>שיעורים קבועים שלא חזרו ליומן</DialogTitle>
          <DialogDescription>התלמיד פעיל. שיעור שעוד לא נוצר אפשר להוסיף מכאן. לשאר צריך למצוא זמן אחר או לשבץ מחדש.</DialogDescription>
        </DialogHeader>
        <ul className="space-y-2" data-testid="return-follow-up">
          {groups.map((group) => (
            <li key={group.key} className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-sm">
              <p className="font-medium text-slate-900">{group.title}</p>
              <p className="text-slate-600">{group.reason}</p>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                {group.dates.map(({ date, to, create }) => {
                  const key = create ? createKey(create) : '';
                  return (
                    <span key={to} className="inline-flex flex-wrap items-center gap-1.5">
                      {create && !done.has(key) ? (
                        <Checkbox
                          checked={chosen.has(key)}
                          onCheckedChange={(checked) => toggle(key, checked === true)}
                          disabled={saving}
                          aria-label={`הוספת השיעור של ${formatDateKey(date)} ליומן`}
                        />
                      ) : null}
                      <Link
                        to={to}
                        target="_blank"
                        rel="noopener"
                        aria-label={`פתיחת היומן בתאריך ${formatDateKey(date)}`}
                        className="text-primary underline-offset-4 hover:underline"
                      >
                        {formatDateKey(date)}
                      </Link>
                      {done.has(key) ? <span className="text-emerald-700">נוסף ליומן</span> : null}
                      {failed.has(key) ? <span role="alert" className="text-red-600">{failed.get(key)}</span> : null}
                    </span>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
