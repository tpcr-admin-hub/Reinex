import { useEffect, useRef } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

function countLessons(count) {
  return count === 1 ? 'שיעור עתידי אחד' : `${count} שיעורים עתידיים`;
}

/**
 * Shown when the server asks what to do with lessons that were already generated from the template.
 * `choice` is readFutureLessonsChoice with the `applyLabel` of the action.
 */
export function FutureLessonsChoice({ choice, disabled, onChoose, onCancel }) {
  const ref = useRef(null);
  // The question can open below the visible part of a long dialog.
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }); }, []);

  return (
    <Alert ref={ref}>
      <AlertCircle className="h-4 w-4" />
      <AlertDescription>
        <div>{`מהשיעור הקבוע כבר נוצרו ${countLessons(choice.affected)} שהשינוי נוגע להם. מה לעשות בהם?`}</div>
        {choice.kept > 0 ? (
          <div className="text-xs text-muted-foreground">{`${countLessons(choice.kept)} עם נוכחות, תיעוד או שינוי ידני יישארו בכל מקרה.`}</div>
        ) : null}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => onChoose('apply')} disabled={disabled}>
            {disabled && <Loader2 className="h-3 w-3 animate-spin ms-1" />}
            {choice.applyLabel}
          </Button>
          <Button size="sm" variant="outline" onClick={() => onChoose('keep')} disabled={disabled}>השארה ללא שינוי</Button>
          <Button size="sm" variant="ghost" onClick={onCancel} disabled={disabled}>ביטול</Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
