import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Loader2, CheckCircle2 } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import ErrorMessageText from '@/components/ui/ErrorMessageText.jsx';
import { withErrorContext } from '@/lib/error-support.js';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { hasFilledAnswers, loadedReportFor } from '@/features/sessions/lib/report-draft.js';
import NewSessionForm, { NewSessionFormFooter } from './NewSessionForm.jsx';
import { buildInitialAnswers } from '@/features/forms/lib/form-schema.js';

const NON_ARRIVAL_STATUSES = new Set(['no_show', 'cancelled_student', 'cancelled_clinic']);

function formatLessonDateTime(isoString) {
  if (!isoString) return '';
  try {
    return new Intl.DateTimeFormat('he-IL', {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(isoString));
  } catch {
    return '';
  }
}

/**
 * Session Reports Phase 3 — the report drawer (fill + submit).
 *
 * Anchored entry contract: the modal opens with a lesson-participant
 * context, never a bare student/date. See
 * src/features/sessions/context/SessionModalContext.jsx for the shared
 * `openSessionReportModal({ lessonParticipantId, studentName, serviceName,
 * lessonDateTime })` contract that Phase 5's pending-reports page will use
 * to open this same modal.
 *
 * On open, resolves the form to fill via
 * GET /api/session-reports?lesson_participant_id=X&mode=context (added in
 * Task 5), which carries the same permission/role guards as POST. Renders
 * the resolved schema with SectionedFormRenderer and submits via
 * POST /api/session-reports. The form shows only when the loaded context belongs to the participant
 * the drawer is open for, and every way out asks first while the report is filled and not saved.
 * There is no loose/unassigned-student flow
 * anymore (Decision #4 in the implementation plan) — every 409 the API can
 * return is mapped to a Hebrew message in src/lib/api-client.js.
 */
export default function NewSessionModal({
  open,
  onClose,
  lessonParticipantId = '',
  studentName = '',
  serviceName = '',
  lessonDateTime = '',
  continuationQueue = [],
  onContinueToNext,
  onCreated,
}) {
  const navigate = useNavigate();
  const { session } = useSupabase();
  const { activeOrgId } = useOrg();

  // { participantId, payload } or { participantId, error } of the last load.
  const [loaded, setLoaded] = useState(null);
  const [answers, setAnswers] = useState({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [validationErrors, setValidationErrors] = useState({});
  const [successReport, setSuccessReport] = useState(null);
  // Phase 4 — personal preanswers bank kept in local state so inline
  // save/delete (from the picker) reflects immediately without a re-fetch.
  const [personalPreanswers, setPersonalPreanswers] = useState({});

  // A renewed session token must not reload the drawer over a report that is being filled.
  const sessionRef = useRef(session);
  useEffect(() => { sessionRef.current = session; }, [session]);
  const latest = useLatestRequest();
  const canFetchContext = Boolean(open && session && activeOrgId && lessonParticipantId);

  const loadContext = useCallback(async () => {
    const isCurrent = latest.begin();
    setLoaded(null);
    setAnswers({});
    setPersonalPreanswers({});
    setIsSubmitting(false);
    setSubmitError('');
    setValidationErrors({});
    setSuccessReport(null);
    if (!canFetchContext) return;
    try {
      const payload = await authenticatedFetch('session-reports', {
        session: sessionRef.current,
        params: {
          org_id: activeOrgId,
          lesson_participant_id: lessonParticipantId,
          mode: 'context',
        },
      });
      if (!isCurrent()) return;
      setAnswers(payload?.form?.form_schema ? buildInitialAnswers(payload.form.form_schema) : {});
      setPersonalPreanswers(payload?.preanswers?.personal || {});
      setLoaded({ participantId: lessonParticipantId, payload });
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load session report context', error);
      setLoaded({
        participantId: lessonParticipantId,
        error: withErrorContext(error, { action: 'טעינת נתוני הדיווח', fallback: 'טעינת נתוני הדיווח נכשלה.' }),
      });
    }
  }, [canFetchContext, activeOrgId, latest, lessonParticipantId]);

  // Opening, closing and moving to another participant all start from an empty drawer.
  useEffect(() => { void loadContext(); }, [loadContext]);

  const current = loadedReportFor(loaded, lessonParticipantId);
  const contextError = current?.error || null;
  const reportContext = current?.payload || null;

  // Phase 4 — inline personal-bank save/delete from the picker. Writes the
  // caller's own Employees.metadata.report_preanswers via the narrow
  // POST /session-reports/preanswers endpoint, then mirrors the result into
  // local state so the picker reflects it immediately.
  const handleSavePersonalPreanswer = useCallback(async (fieldKey, nextEntries) => {
    const updated = await authenticatedFetch('session-reports/preanswers', {
      session,
      method: 'POST',
      body: {
        org_id: activeOrgId,
        field_key: fieldKey,
        answers: nextEntries,
      },
    });
    setPersonalPreanswers(updated?.report_preanswers || {});
  }, [session, activeOrgId]);

  const handleSubmit = useCallback(async ({ answers: submittedAnswers, validationErrors: errors }) => {
    if (errors && Object.keys(errors).length > 0) {
      setValidationErrors(errors);
      // The marked fields are on screen after this render; go to the first one.
      window.requestAnimationFrame(() => {
        const form = document.getElementById('new-session-report-form');
        const field = form?.querySelector('[aria-invalid="true"]') || document.getElementById(Object.keys(errors)[0]);
        field?.scrollIntoView({ block: 'center' });
        field?.focus?.({ preventScroll: true });
      });
      return;
    }
    setValidationErrors({});
    setIsSubmitting(true);
    setSubmitError('');
    try {
      const created = await authenticatedFetch('session-reports', {
        session,
        method: 'POST',
        body: {
          org_id: activeOrgId,
          lesson_participant_id: lessonParticipantId,
          answers: submittedAnswers,
        },
      });
      toast.success('הדיווח נשמר', { duration: 2500, position: 'top-center' });
      setSuccessReport(created);
      setIsSubmitting(false);
      await Promise.resolve(onCreated?.(created));
      window.dispatchEvent(new CustomEvent('session-report-created', { detail: { report: created } }));
    } catch (error) {
      console.error('Failed to save session report', error);
      setIsSubmitting(false);
      setSubmitError(withErrorContext(error, { action: 'שמירת הדיווח', fallback: 'שמירת הדיווח נכשלה.' }));
    }
  }, [session, activeOrgId, lessonParticipantId, onCreated]);

  const resolvedStudentName = reportContext?.participant?.student_name || studentName;
  const resolvedServiceName = reportContext?.service?.name || serviceName;
  const resolvedLessonDateTime = reportContext?.lesson?.datetime_start || lessonDateTime;

  const dialogTitle = resolvedStudentName ? `דיווח מפגש — ${resolvedStudentName}` : 'דיווח מפגש';
  const dialogDescription = useMemo(() => {
    const parts = [];
    if (resolvedServiceName) parts.push(resolvedServiceName);
    const formattedDate = formatLessonDateTime(resolvedLessonDateTime);
    if (formattedDate) parts.push(formattedDate);
    return parts.join(' · ');
  }, [resolvedServiceName, resolvedLessonDateTime]);

  const participantStatus = reportContext?.participant?.participant_status || '';
  const lessonCancelled = reportContext?.lesson?.status === 'cancelled';
  const lessonNotStarted = reportContext?.lesson && reportContext.lesson.has_started !== true;
  const participantDidNotAttend = NON_ARRIVAL_STATUSES.has(participantStatus);
  const canRenderForm = Boolean(reportContext?.form)
    && !reportContext?.existing_report_id
    && !lessonCancelled
    && !lessonNotStarted
    && !participantDidNotAttend
    && !successReport;

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: canRenderForm && hasFilledAnswers(reportContext.form.form_schema, answers),
    busy: isSubmitting,
    onClose,
    description: 'הדיווח שמולא לא יישמר.',
  });

  const nextPendingReport = Array.isArray(continuationQueue) ? continuationQueue[0] : null;

  const handleOpenPendingReports = useCallback(() => {
    onClose?.();
    navigate('/pending-reports');
  }, [navigate, onClose]);

  const footer = canRenderForm ? (
    <NewSessionFormFooter
      onSubmit={() => document.getElementById('new-session-report-form')?.requestSubmit()}
      onCancel={requestClose}
      isSubmitting={isSubmitting}
    />
  ) : successReport ? (
    <div className="w-full space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {nextPendingReport ? (
          <Button onClick={onContinueToNext}>
            לדיווח הבא{nextPendingReport.studentName ? ` — ${nextPendingReport.studentName}` : ''}
          </Button>
        ) : null}
        <Button variant={nextPendingReport ? 'outline' : 'default'} onClick={handleOpenPendingReports}>
          לדיווחים הממתינים
        </Button>
      </div>
      <Button variant="outline" className="w-full" onClick={onClose}>סגירה</Button>
    </div>
  ) : null;

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogContent className="sm:max-w-xl" footer={footer}>
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          {dialogDescription ? <DialogDescription>{dialogDescription}</DialogDescription> : null}
        </DialogHeader>

        {!lessonParticipantId ? (
          <div className="space-y-sm text-sm text-neutral-600">
            <p>לא נמצא מפגש לתיעוד.</p>
          </div>
        ) : !current ? (
          <div className="flex items-center justify-center gap-sm py-lg text-neutral-600" role="status">
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            <span>טוענים את נתוני המפגש...</span>
          </div>
        ) : contextError ? (
          <div className="flex flex-col items-start gap-2 rounded-lg bg-red-50 p-md text-sm text-red-700" role="alert">
            <ErrorMessageText as="span" error={contextError} fallback="טעינת נתוני הדיווח נכשלה." showDetails supportClassName="text-red-700" />
            <Button type="button" variant="outline" size="sm" onClick={() => void loadContext()}>ניסיון חוזר</Button>
          </div>
        ) : successReport ? (
          <div className="flex flex-col items-center gap-sm py-lg text-center">
            <CheckCircle2 className="h-10 w-10 text-success" aria-hidden="true" />
            <p className="text-base font-semibold text-success">הדיווח נשמר</p>
          </div>
        ) : !reportContext?.service?.report_form_id ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            לשירות זה לא הוגדר טופס דיווח. יש להגדיר טופס דיווח בהגדרות השירות לפני תיעוד מפגשים.
          </div>
        ) : !reportContext?.form ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            טופס הדיווח של השירות עדיין לא פורסם.
          </div>
        ) : reportContext?.existing_report_id ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            כבר יש דיווח למפגש הזה.
          </div>
        ) : lessonCancelled ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            לא ניתן לדווח על שיעור שבוטל.
          </div>
        ) : participantDidNotAttend ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            אי אפשר לדווח על מי שסומנו כהיעדרות או כביטול.
          </div>
        ) : lessonNotStarted ? (
          <div className="rounded-lg bg-amber-50 p-md text-sm text-amber-800" role="alert">
            ניתן למלא דיווח רק לאחר תחילת המפגש.
          </div>
        ) : (
          <NewSessionForm
            formSchema={reportContext.form.form_schema}
            visibilityRules={reportContext.form.visibility_rules || []}
            answers={answers}
            onAnswersChange={setAnswers}
            onSubmit={handleSubmit}
            onCancel={requestClose}
            isSubmitting={isSubmitting}
            error={submitError}
            validationErrors={validationErrors}
            renderFooterOutside
            servicePreanswers={reportContext.preanswers?.service || null}
            personalPreanswers={personalPreanswers}
            preanswersCap={reportContext.preanswers?.cap}
            canEditPersonalPreanswers={Boolean(reportContext.preanswers)}
            onSavePersonalPreanswer={handleSavePersonalPreanswer}
          />
        )}

        {Object.keys(validationErrors).length > 0 ? (
          <p role="alert" className="text-sm text-red-600 text-start">יש להשלים את כל השדות הנדרשים.</p>
        ) : null}
      </DialogContent>
    </Dialog>
    {discardDialog}
    </>
  );
}
