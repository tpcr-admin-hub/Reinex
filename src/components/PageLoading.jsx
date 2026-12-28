import React from 'react';
import { cn } from '@/lib/utils';

export default function PageLoading({ fullScreen = false }) {
  return (
    <div
      role="status"
      className={cn('flex flex-col items-center justify-center gap-4 text-slate-600', fullScreen ? 'min-h-screen bg-slate-50' : 'py-24')}
    >
      <div className="h-12 w-12 animate-spin rounded-full border-4 border-slate-200 border-t-primary" aria-hidden="true" />
      <p className="text-sm font-medium">טוענים...</p>
    </div>
  );
}
