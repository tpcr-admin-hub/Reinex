import React, { useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/lib/toast.jsx';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
} from 'lucide-react';

const VALIDATION_STATES = {
  idle: 'idle',
  validating: 'validating',
  success: 'success',
  error: 'error',
};

function DiagnosticsList({ diagnostics }) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3" role="status" aria-live="polite">
      {diagnostics.map((item) => {
        const key = `${item.check_name}-${item.details}`;
        return (
          <div
            key={key}
            className="flex flex-col gap-1 rounded-xl border border-slate-200 bg-slate-50 p-3"
          >
            <div className="flex items-center gap-2 text-sm font-medium text-slate-800">
              {item.success ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" aria-hidden="true" />
              ) : (
                <AlertCircle className="w-4 h-4 text-amber-600" aria-hidden="true" />
              )}
              <span>{item.check_name}</span>
            </div>
            <p className="text-xs text-slate-600">{item.details}</p>
          </div>
        );
      })}
    </div>
  );
}

export default function SetupAssistant() {
  const { activeOrg, recordVerification } = useOrg();
  const { authClient, loading, session } = useSupabase();
  const [validationState, setValidationState] = useState(VALIDATION_STATES.idle);
  const [validationError, setValidationError] = useState('');
  const [diagnostics, setDiagnostics] = useState([]);
  const [savingState, setSavingState] = useState('idle');
  const [verifiedNow, setVerifiedNow] = useState(null);
  const savedAt = verifiedNow || activeOrg?.verified_at || null;

  const supabaseReady = useMemo(() => !loading && Boolean(authClient) && Boolean(session), [authClient, loading, session]);

  const handleValidateAndSave = async () => {
    if (!activeOrg) {
      toast.error('יש לבחור ארגון פעיל לפני הבדיקה.');
      return;
    }
    if (!supabaseReady) {
      toast.error('החיבור עדיין נטען. יש לנסות שוב בעוד רגע.');
      return;
    }
    if (!authClient) {
      toast.error('חיבור הנתונים אינו זמין. יש לרענן את העמוד.');
      return;
    }

    setValidationError('');
    setDiagnostics([]);
    setValidationState(VALIDATION_STATES.validating);
    setSavingState('saving');

    try {
      const { data, error } = await authClient.rpc('setup_assistant_diagnostics');
      if (error) {
        throw error;
      }

      const normalizedDiagnostics = Array.isArray(data) ? data : [];
      setDiagnostics(normalizedDiagnostics);
      const allChecksPassed = normalizedDiagnostics.every((item) => item && item.success === true);

      if (!allChecksPassed) {
        setValidationState(VALIDATION_STATES.error);
        setValidationError('הבדיקה זיהתה רכיבים חסרים במסד הנתונים. יש להריץ את המיגרציות ולנסות שוב.');
        return;
      }

      setVerifiedNow(new Date().toISOString());
      setValidationState(VALIDATION_STATES.success);
      toast.success('החיבור אומת בהצלחה.');

      try {
        await recordVerification(activeOrg.id);
      } catch (recordError) {
        console.error('Failed to record verification timestamp', recordError);
      }
    } catch (error) {
      console.error('Setup assistant validation failed', error);
      const fallback = 'הבדיקה נכשלה. יש לנסות שוב.';
      setValidationError(fallback);
      setValidationState(VALIDATION_STATES.error);
      toast.apiError(error, { fallback });
    } finally {
      setSavingState('idle');
    }
  };

  const renderValidationStatus = () => {
    if (validationState === VALIDATION_STATES.success) {
      return (
        <div className="flex items-center gap-2 text-sm text-emerald-700">
          <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
          <span>כל הבדיקות עברו בהצלחה.</span>
        </div>
      );
    }

    if (validationState === VALIDATION_STATES.validating) {
      return (
        <div className="flex items-center gap-2 text-sm text-slate-600">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>מריץ בדיקות...</span>
        </div>
      );
    }

    if (validationState === VALIDATION_STATES.error && validationError) {
      return (
        <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <AlertCircle className="w-4 h-4 mt-0.5" aria-hidden="true" />
          <span>{validationError}</span>
        </div>
      );
    }

    return (
      <p className="text-sm text-slate-600">
        הבדיקה עוברת על הטבלאות, ההרשאות והפונקציות שהמערכת צריכה.
      </p>
    );
  };

  const validationBadge = validationState === VALIDATION_STATES.success
    ? (
        <Badge className="bg-emerald-100 text-emerald-700 border border-emerald-200">
          תקין
        </Badge>
      )
    : validationState === VALIDATION_STATES.validating
      ? (
          <Badge className="bg-blue-100 text-blue-700 border border-blue-200">
            בבדיקה
          </Badge>
        )
      : null;

  return (
    <Card className="border-0 shadow-xl bg-white/80">
      <CardHeader className="border-b border-slate-200">
        <CardTitle className="text-2xl font-semibold text-slate-900 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span>בדיקת מסד הנתונים</span>
          {savedAt ? (
            <span className="text-sm font-normal text-slate-500">
              בדיקה אחרונה: {new Date(savedAt).toLocaleString('he-IL')}
            </span>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 p-6">
        {validationBadge}
        {renderValidationStatus()}
        <Button
          type="button"
          onClick={handleValidateAndSave}
          disabled={savingState === 'saving'}
          className="gap-2"
        >
          {savingState === 'saving' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : null}
          {savingState === 'saving' ? 'בבדיקה...' : 'בדיקה'}
        </Button>
        <DiagnosticsList diagnostics={diagnostics} />
      </CardContent>
    </Card>
  );
}
