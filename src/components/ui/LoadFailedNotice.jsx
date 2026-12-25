import React from 'react';
import { Button } from '@/components/ui/button.jsx';
import ErrorDetails from '@/components/ui/ErrorDetails.jsx';
import { cn } from '@/lib/utils.js';

/**
 * A block whose data could not be loaded: one short Hebrew line, "ניסיון חוזר", and the error's
 * details when the caught error is passed. It replaces the block's content, so a failed load never
 * reads as an empty list or as ₪0 (docs/project-rules/20, "A failed load is not an empty one").
 */
export default function LoadFailedNotice({ message, onRetry = null, retrying = false, error = null, className = '' }) {
  return (
    <div role="alert" data-testid="load-failed" className={cn('flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-slate-700', className)}>
      <span>{message}</span>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={() => void onRetry()} disabled={retrying}>ניסיון חוזר</Button>
      ) : null}
      {error && typeof error === 'object' ? <ErrorDetails error={error} message={message} className="mt-0" /> : null}
    </div>
  );
}
