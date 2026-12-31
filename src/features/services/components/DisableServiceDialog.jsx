import { useCallback, useEffect, useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { authenticatedFetch } from '@/lib/api-client.js';
import { localDateKey } from '@/lib/local-time.js';
import { describeServiceDisabling } from '../lib/disable-summary.js';

/** Asks before a service is disabled, with what uses it now. `service` null means closed. */
export default function DisableServiceDialog({ service, orgId, onCancel, onConfirm }) {
  const serviceId = service?.id || '';
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState(null);
  const latest = useLatestRequest();

  const load = useCallback(async () => {
    const isCurrent = latest.begin();
    setUsage(null);
    setError(null);
    if (!serviceId) return;
    try {
      const data = await authenticatedFetch(`services/${serviceId}`, { params: { org_id: orgId, view: 'usage' } });
      if (isCurrent()) setUsage(data);
    } catch (loadError) {
      console.error('Failed to load what uses the service', loadError);
      if (isCurrent()) setError(loadError);
    }
  }, [latest, orgId, serviceId]);

  useEffect(() => { void load(); }, [load]);

  return (
    <AlertDialog open={Boolean(service)} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>להשבית את &quot;{service?.name}&quot;?</AlertDialogTitle>
          <AlertDialogDescription>אי אפשר יהיה לקבוע שיעורים חדשים לשירות. אפשר להפעיל אותו שוב בכל עת.</AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <LoadFailedNotice message="לא הצלחנו לבדוק אילו שיעורים יושפעו." error={error} onRetry={load} />
        ) : usage ? (
          <ul className="list-disc space-y-1 ps-5 text-sm">
            {describeServiceDisabling(usage, localDateKey(usage.last_lesson_at)).map((line) => <li key={line}>{line}</li>)}
          </ul>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">בודקים אילו שיעורים יושפעו...</p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>חזרה</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} disabled={!usage}>השבתת השירות</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
