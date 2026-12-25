import React, { useEffect, useMemo, useState } from 'react';
import { Ban, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/auth/AuthContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { withErrorContext } from '@/lib/error-support.js';
import { toast } from '@/lib/toast.jsx';
import ErrorMessageText from '@/components/ui/ErrorMessageText.jsx';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';
import { normalizeFormSchema } from '@/features/forms/lib/form-schema.js';
import { isAdminOrOffice } from '@/features/students/utils/endpoints.js';
import { reportActions } from '../lib/saved-report.js';
import NewSessionForm, { NewSessionFormFooter } from './NewSessionForm.jsx';
import ReportView from './ReportView.jsx';

const EMPTY_RULES = [];

/**
 * A saved session report: reading it, correcting its answers (who wrote it, or the office) and voiding
 * it (the office only, with a reason). `onChanged` gets the saved row. A correction is saved only over
 * the version that is on screen; the server refuses it when someone else saved in between.
 */
export default function SavedReportDialog({ report, title = 'דוח מפגש', description = '', onClose, onChanged }) {
  const { user } = useAuth();
  const { activeOrg, activeOrgId } = useOrg();
  const [mode, setMode] = useState('view');
  const [answers, setAnswers] = useState({});
  const [reason, setReason] = useState('');
  const [validationErrors, setValidationErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const reportId = report?.id || '';

  useEffect(() => {
    setMode('view');
    setReason('');
    setError(null);
    setValidationErrors({});
  }, [reportId]);

  const schema = useMemo(
    () => (report?.metadata?.form_schema_snapshot ? normalizeFormSchema(report.metadata.form_schema_snapshot) : null),
    [report],
  );
  const actions = reportActions(report, { userId: user?.id, isOffice: isAdminOrOffice(activeOrg?.membership?.role) });
  const answersChanged = mode === 'edit' && JSON.stringify(answers) !== JSON.stringify(report?.answers || {});

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: answersChanged || (mode === 'void' && Boolean(reason.trim())),
    busy: saving,
    onClose,
  });

  const startEdit = () => {
    setAnswers(report.answers || {});
    setError(null);
    setValidationErrors({});
    setMode('edit');
  };

  async function save(body, { success, fallback }) {
    setSaving(true);
    setError(null);
    try {
      const saved = await authenticatedFetch(`session-reports/${reportId}`, {
        method: 'PATCH',
        body: { org_id: activeOrgId, expected_last_edited_at: report.metadata?.last_edited_at || null, ...body },
      });
      toast.success(success);
      setMode('view');
      onChanged?.(saved);
      onClose();
    } catch (saveError) {
      console.error('Failed to change a saved session report', saveError);
      setError(withErrorContext(saveError, { action: 'עדכון הדיווח', fallback }));
    } finally {
      setSaving(false);
    }
  }

  const submitEdit = ({ answers: nextAnswers, validationErrors: errors }) => {
    setValidationErrors(errors || {});
    if (errors && Object.keys(errors).length > 0) return;
    void save({ answers: nextAnswers }, { success: 'התיקון נשמר.', fallback: 'שמירת התיקון נכשלה.' });
  };

  let footer = null;
  if (mode === 'edit') {
    footer = (
      <NewSessionFormFooter
        onSubmit={() => document.getElementById('new-session-report-form')?.requestSubmit()}
        onCancel={requestClose}
        isSubmitting={saving}
      />
    );
  } else if (mode === 'void') {
    footer = (
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={() => setMode('view')}>חזרה לדיווח</Button>
        <Button
          type="button"
          variant="destructive"
          disabled={saving || !reason.trim()}
          onClick={() => void save({ void: true, reason: reason.trim() }, { success: 'הדיווח בוטל.', fallback: 'ביטול הדיווח נכשל.' })}
        >
          ביטול הדיווח
        </Button>
      </div>
    );
  } else if (actions.canCorrect || actions.canVoid) {
    footer = (
      <div className="flex justify-end gap-2">
        {actions.canVoid ? (
          <Button type="button" variant="ghost" className="gap-1 text-red-700 hover:text-red-800" onClick={() => { setError(null); setMode('void'); }}>
            <Ban className="h-4 w-4" aria-hidden="true" />
            נשמר בטעות
          </Button>
        ) : null}
        {actions.canCorrect ? (
          <Button type="button" variant="outline" className="gap-1" onClick={startEdit}>
            <Pencil className="h-4 w-4" aria-hidden="true" />
            תיקון
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <Dialog open={Boolean(report)} onOpenChange={(next) => { if (!next) requestClose(); }}>
        <DialogContent className="sm:max-w-2xl" footer={footer}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
          {report?.voided_at ? (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">הדיווח בוטל: {report.metadata?.void_reason || 'ללא סיבה'}</p>
          ) : null}
          {mode === 'edit' ? (
            <NewSessionForm
              formSchema={schema}
              visibilityRules={report?.metadata?.visibility_rules_snapshot || EMPTY_RULES}
              answers={answers}
              onAnswersChange={setAnswers}
              onSubmit={submitEdit}
              onCancel={requestClose}
              isSubmitting={saving}
              error={error || ''}
              validationErrors={validationErrors}
              renderFooterOutside
            />
          ) : null}
          {mode === 'edit' && Object.keys(validationErrors).length > 0 ? (
            <p role="alert" className="text-start text-sm text-red-600">יש להשלים את כל השדות הנדרשים.</p>
          ) : null}
          {mode === 'void' ? (
            <div className="space-y-2">
              <p className="text-sm text-slate-700">הדיווח יישאר בתיק התלמיד עם הסימון &quot;בוטל&quot;, ואפשר יהיה לשמור דיווח חדש או לסמן היעדרות.</p>
              <Label htmlFor="void-report-reason">למה הדיווח מבוטל?</Label>
              <Textarea id="void-report-reason" rows={2} maxLength={300} value={reason} disabled={saving} onChange={(event) => setReason(event.target.value)} />
              {error ? <ErrorMessageText error={error} showDetails /> : null}
            </div>
          ) : null}
          {mode === 'view' && report ? <ReportView report={report} /> : null}
        </DialogContent>
      </Dialog>
      {discardDialog}
    </>
  );
}
