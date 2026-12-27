import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, Copy, Loader2, LogOut, Pause, Pencil, Play, Send } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import ProfileMasterStrip from '@/components/ui/ProfileMasterStrip.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { changeStudentStatus } from '@/features/students/api/students.js';
import { describeStudentStatus } from '@/features/students/utils/student-status.js';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import SuspendStudentDialog from '@/features/students/components/SuspendStudentDialog.jsx';
import LeaveClientDialog from '@/features/clients/components/LeaveClientDialog.jsx';
import SendFormDialog from '@/features/students/components/SendFormDialog.jsx';
import { formatStudentName } from '@/features/students/utils/name-utils.js';
import { WALLET_CHANGED_EVENT } from '@/features/finance/lib/wallet-statement.js';
import { coerceAgorot, formatCurrency } from '@/lib/currency.js';
import { ageOn } from '@/lib/birth-date.js';
import { todayKey } from '@/lib/local-time.js';

function getInitials(student) {
  const first = student?.first_name?.[0] || '';
  const last = student?.last_name?.[0] || '';
  return (first + last) || '?';
}

function isStudentActive(student) {
  const value = student?.is_active;
  if (value === false || value === 0) return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'לא') {
      return false;
    }
  }
  return true;
}

/**
 * The head of the student page. `onStatusChanged(statusChange)` runs after a suspension or a
 * return and refreshes the student. The balance is asked for and shown only with
 * `canViewBalance`; a number that failed to load is "—", never 0.
 */
export default function StudentHeader({
  student,
  canEdit = false,
  isUpdating = false,
  canViewBalance = false,
  onEdit,
  onStatusChanged,
  requiredFormsCompliance = [],
}) {
  const navigate = useNavigate();
  const { session } = useSupabase();
  const { activeOrg } = useOrg();
  const [suspendDialogOpen, setSuspendDialogOpen] = useState(false);
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const [sendFormDialogOpen, setSendFormDialogOpen] = useState(false);
  const [isSuspendingOrDeleting, setIsSuspendingOrDeleting] = useState(false);
  const [localStudentOverride, setLocalStudentOverride] = useState(null);
  const [templatesCount, setTemplatesCount] = useState(null);
  const [balance, setBalance] = useState(null);
  const latestTemplates = useLatestRequest();
  const latestBalance = useLatestRequest();

  const displayStudent = localStudentOverride?.id === student?.id ? localStudentOverride : student;
  const activeOrgId = activeOrg?.id || '';
  const isSuspended = !isStudentActive(displayStudent);
  const statusView = describeStudentStatus(displayStudent);
  // The return makes the student active from today onward; it also cancels a suspension or a leaving
  // that is scheduled ahead.
  const canReactivate = isSuspended || statusView.state === 'suspension_scheduled';
  const medicalFlags = useMemo(
    () => (Array.isArray(displayStudent?.medical_flags) ? displayStudent.medical_flags : []),
    [displayStudent?.medical_flags],
  );

  const hasMissingRequiredForms = useMemo(
    () => Array.isArray(requiredFormsCompliance) && requiredFormsCompliance.some((e) => e.status !== 'submitted'),
    [requiredFormsCompliance],
  );

  const alertPills = useMemo(() => {
    const pills = medicalFlags.map((flag, index) => ({
      key: `medical-${flag}-${index}`,
      label: flag,
      icon: <AlertCircle className="h-3 w-3" />,
    }));
    if (hasMissingRequiredForms) {
      pills.push({
        key: 'required-forms-missing',
        label: 'טופס חובה חסר',
        icon: <AlertCircle className="h-3 w-3" />,
        className: 'border-amber-300 bg-amber-50 text-amber-800',
      });
    }
    return pills;
  }, [hasMissingRequiredForms, medicalFlags]);

  const loadTemplatesCount = useCallback(async () => {
    if (!student?.id || !session || !activeOrgId) return;
    const isCurrent = latestTemplates.begin();
    try {
      const templates = await authenticatedFetch('lesson-templates', {
        session,
        params: { org_id: activeOrgId, student_id: student.id },
      });
      if (!isCurrent()) return;
      setTemplatesCount(Array.isArray(templates) ? templates.filter((template) => template?.is_active !== false).length : null);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load the student regular lessons', error);
      setTemplatesCount(null);
    }
  }, [activeOrgId, latestTemplates, session, student?.id]);

  const loadBalance = useCallback(async () => {
    if (!canViewBalance || !student?.id || !session || !activeOrgId) return;
    const isCurrent = latestBalance.begin();
    try {
      const payload = await authenticatedFetch('billing', {
        session,
        params: { org_id: activeOrgId, view: 'wallet', student_id: student.id },
      });
      if (!isCurrent()) return;
      setBalance(payload?.wallet ? coerceAgorot(payload.wallet.balance) : null);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load the student balance', error);
      setBalance(null);
    }
  }, [activeOrgId, canViewBalance, latestBalance, session, student?.id]);

  // Numbers of the previous student never stand beside the next one's name.
  useEffect(() => {
    setTemplatesCount(null);
    setBalance(null);
  }, [student?.id]);

  useEffect(() => { void loadTemplatesCount(); }, [loadTemplatesCount]);
  useEffect(() => { void loadBalance(); }, [loadBalance]);

  // The balance changes on the wallet tab: reload it with the wallet.
  useEffect(() => {
    const reload = () => { void loadBalance(); };
    window.addEventListener(WALLET_CHANGED_EVENT, reload);
    return () => window.removeEventListener(WALLET_CHANGED_EVENT, reload);
  }, [loadBalance]);

  useEffect(() => {
    setLocalStudentOverride(null);
  }, [student?.id, student?.is_active, student?.status_next_on]);

  if (!displayStudent) return null;

  const handleReactivate = async () => {
    if (!activeOrgId || isSuspendingOrDeleting) return;

    setIsSuspendingOrDeleting(true);
    const toastId = toast.loading('שומרים...');
    try {
      const saved = await changeStudentStatus(displayStudent, { isActive: true }, { orgId: activeOrgId, session });
      // The saved status shows even when the refresh below fails.
      setLocalStudentOverride(saved);
      toast.success('התלמיד פעיל', { id: toastId });
      await onStatusChanged?.(saved?.status_change || null);
      void loadBalance();
    } catch (error) {
      console.error('Failed to reactivate student', error);
      toast.dismiss(toastId);
      toast.apiError(error, { action: 'החזרת תלמיד לפעילות', fallback: 'ההחזרה לפעילות נכשלה.' });
    } finally {
      setIsSuspendingOrDeleting(false);
    }
  };

  const handleCopyId = () => {
    if (displayStudent?.id) {
      navigator.clipboard.writeText(displayStudent.id).then(
        () => toast.success('המזהה הועתק'),
        () => toast.error('ההעתקה נכשלה.'),
      );
    }
  };

  const age = ageOn(displayStudent?.date_of_birth, todayKey());

  const subtitleParts = [];
  if (displayStudent?.identity_number) subtitleParts.push(`ת.ז. ${displayStudent.identity_number}`);
  if (age != null) subtitleParts.push(`גיל ${age}`);
  else if (canViewBalance) subtitleParts.push('חסר תאריך לידה');

  const kpis = [
    {
      label: 'שיעורים קבועים',
      value: templatesCount ?? '—',
      className: 'text-slate-900',
    },
    ...(canViewBalance ? [
      {
        label: 'זכות',
        value: balance === null ? '—' : formatCurrency(Math.max(balance, 0)),
        className: balance > 0 ? 'text-emerald-700' : 'text-slate-900',
      },
      {
        label: 'חוב',
        value: balance === null ? '—' : formatCurrency(Math.max(-balance, 0)),
        className: balance < 0 ? 'text-red-600' : 'text-slate-900',
      },
    ] : []),
  ];

  const primaryActions = canEdit ? [
    {
      label: 'עריכה',
      icon: <Pencil className="h-4 w-4" />,
      onClick: onEdit,
      disabled: isUpdating || isSuspendingOrDeleting,
    },
    {
      label: 'שליחת טופס',
      icon: <Send className="h-4 w-4" />,
      onClick: () => setSendFormDialogOpen(true),
      disabled: isUpdating || isSuspendingOrDeleting,
    },
  ] : [];

  const moreActions = canEdit ? [
    {
      label: 'העתקת מזהה',
      icon: <Copy className="h-4 w-4" />,
      onClick: handleCopyId,
    },
    { separator: true },
    {
      label: isSuspended ? 'החזרה לפעילות' : canReactivate ? 'ביטול ההפסקה המתוכננת' : 'השהיה',
      icon: isSuspendingOrDeleting
        ? <Loader2 className="h-4 w-4 animate-spin" />
        : canReactivate
          ? <Play className="h-4 w-4" />
          : <Pause className="h-4 w-4" />,
      onClick: () => {
        if (canReactivate) {
          void handleReactivate();
        } else {
          setSuspendDialogOpen(true);
        }
      },
      disabled: isUpdating || isSuspendingOrDeleting,
      className: 'text-amber-600 focus:text-amber-600',
    },
    ...(isSuspended && !templatesCount ? [] : [{
      label: 'עזיבה',
      icon: <LogOut className="h-4 w-4" />,
      onClick: () => setLeaveDialogOpen(true),
      disabled: isUpdating || isSuspendingOrDeleting,
      className: 'text-red-600 focus:text-red-600',
    }]),
  ] : [
    {
      label: 'העתקת מזהה',
      icon: <Copy className="h-4 w-4" />,
      onClick: handleCopyId,
    },
  ];

  return (
    <>
      <ProfileMasterStrip
        onBack={() => navigate('/students-list')}
        backLabel="חזרה לרשימת התלמידים"
        avatarFallback={getInitials(displayStudent)}
        name={formatStudentName(displayStudent)}
        status={{
          label: statusView.label,
          className: statusView.state === 'inactive'
            ? 'border-red-200 bg-red-50 text-red-700'
            : statusView.state === 'suspended' || statusView.state === 'suspension_scheduled'
              ? 'border-amber-200 bg-amber-50 text-amber-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-700',
        }}
        subtitle={subtitleParts.join(' · ')}
        alertPills={alertPills}
        kpis={kpis}
        primaryActions={primaryActions}
        moreActions={moreActions}
      />

      <SuspendStudentDialog
        open={suspendDialogOpen}
        onOpenChange={setSuspendDialogOpen}
        student={displayStudent}
        orgId={activeOrgId}
        session={session}
        onSuccess={async (statusChange) => {
          await onStatusChanged?.(statusChange);
          await loadBalance();
        }}
      />

      <LeaveClientDialog
        open={leaveDialogOpen}
        onOpenChange={setLeaveDialogOpen}
        name={formatStudentName(displayStudent)}
        onLeave={async (date) => {
          const saved = await changeStudentStatus(displayStudent, {
            isActive: false, leaving: true, effectiveDate: date,
          }, { orgId: activeOrgId, session });
          return saved?.status_change || null;
        }}
        onDone={async (statusChange) => {
          await onStatusChanged?.(statusChange);
          await Promise.all([loadBalance(), loadTemplatesCount()]);
        }}
      />

      <SendFormDialog
        open={sendFormDialogOpen}
        onOpenChange={setSendFormDialogOpen}
        student={displayStudent}
      />
    </>
  );
}
