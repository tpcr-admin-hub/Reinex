import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Play, Loader2 } from 'lucide-react';
import { useOnboardingStatus } from '../hooks/useOnboardingStatus.js';
import { getTourSteps } from './TourSteps.jsx';
import { useUserRole } from '../hooks/useUserRole.js';
import { openTour } from '../customTour.js';

/**
 * A quiet line in the settings that opens the guided tour again
 */
export function OnboardingCard() {
  const { completed, reset } = useOnboardingStatus();
  const { role } = useUserRole();
  const [isStarting, setIsStarting] = useState(false);

  const handleStartTour = async () => {
    setIsStarting(true);
    await reset();

    // Small delay to ensure UI updates before measuring targets
    setTimeout(() => {
      const steps = getTourSteps(role);
      openTour(steps, {
        // Manual launch should not mark onboarding completed; just stop the spinner
        onClose: () => setIsStarting(false),
      });
    }, 300);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm text-slate-700">
      <span>סיור מודרך של המסכים העיקריים</span>
      <Button size="sm" variant="outline" className="gap-2" onClick={handleStartTour} disabled={isStarting}>
        {isStarting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
        {completed ? 'הפעלה חוזרת' : 'התחלת הסיור'}
      </Button>
    </div>
  );
}
