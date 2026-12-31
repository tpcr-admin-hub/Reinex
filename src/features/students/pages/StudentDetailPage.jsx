import React, { useCallback, useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { Skeleton } from '@/components/ui/skeleton.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { describeError, resolveUserErrorMessage } from '@/lib/error-support.js';
import { isAdminOrOffice, normalizeMembershipRole, isAdminRole } from '@/features/students/utils/endpoints.js';
import { toast } from '@/lib/toast.jsx';
import { fetchStudentById, updateStudentFromForm } from '@/features/students/api/students.js';
import { studentSaveErrorMessage } from '@/features/students/utils/student-update.js';
import ReturnFollowUpDialog from '@/features/students/components/ReturnFollowUpDialog.jsx';
import EditStudentModal from '@/features/admin/components/EditStudentModal.jsx';
import StudentHeader from '@/features/students/components/StudentHeader.jsx';
import StudentOverviewTab from '@/features/students/components/StudentOverviewTab.jsx';
import StudentScheduleTab from '@/features/students/components/StudentScheduleTab.jsx';
import StudentHistoryTab from '@/features/students/components/StudentHistoryTab.jsx';
import StudentDocumentsTab from '@/features/students/components/StudentDocumentsTab.jsx';
import StudentFinancialTab from '@/features/students/components/StudentFinancialTab.jsx';
import StudentFormsTab from '@/features/students/components/StudentFormsTab.jsx';
import StudentReportsTab from '@/features/students/components/StudentReportsTab.jsx';
import DetailTabsShell from '@/components/ui/DetailTabsShell.jsx';
import { useSessionReportsEnabled } from '@/features/sessions/config/session-reports-permission.js';

function RefreshFailedLine({ message, onRetry }) {
  return (
    <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
      <span>{message}</span>
      <Button type="button" variant="outline" size="sm" onClick={() => void onRetry()}>ניסיון חוזר</Button>
    </div>
  );
}

/**
 * StudentDetailPage: Lightweight Shell
 * 
 * Responsibilities:
 * - Fetch & hold core student + guardian data
 * - Route tab parameter and delegate to specific tab components
 * - Manage student edit modal
 * - Each tab fetches its own data independently
 * 
 * Key: Keep this <200 lines. All specific fetching moves to tabs.
 */
export default function StudentDetailPage() {
  const { id: studentIdParam, tab: tabParam } = useParams();
  const navigate = useNavigate();
  const studentId = typeof studentIdParam === 'string' ? studentIdParam : '';

  const { loading: supabaseLoading, session } = useSupabase();
  const { activeOrg } = useOrg();
  // The last loaded student; the page shows it only while it is the student of the address.
  const [loadedStudent, setLoadedStudent] = useState(null);
  const [studentError, setStudentError] = useState(null);
  const [isLoadingStudent, setIsLoadingStudent] = useState(false);
  const student = loadedStudent?.id === studentId ? loadedStudent : null;
  const latestStudent = useLatestRequest();

  // Required forms compliance
  const [requiredFormsCompliance, setRequiredFormsCompliance] = useState([]);
  const [complianceFailed, setComplianceFailed] = useState(false);
  const latestCompliance = useLatestRequest();

  // Edit modal
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isOpeningEdit, setIsOpeningEdit] = useState(false);
  const [statusChange, setStatusChange] = useState(null); // What a status change did to the calendar
  // Mounts the lesson tabs again after their lessons changed: a status change, or lessons added after a return.
  const [lessonsVersion, setLessonsVersion] = useState(0);
  const reloadLessons = () => setLessonsVersion((version) => version + 1);
  const [isUpdatingStudent, setIsUpdatingStudent] = useState(false);
  const [updateError, setUpdateError] = useState('');

  const activeOrgId = activeOrg?.id || null;
  const membershipRole = normalizeMembershipRole(activeOrg?.membership?.role);
  const canEdit = isAdminOrOffice(membershipRole);
  const canViewFinance = canEdit;
  const canViewAuditLog = isAdminRole(membershipRole);
  const sessionReportsEnabled = useSessionReportsEnabled();

  const canFetch = Boolean(
    studentId &&
    session &&
    activeOrgId &&
    !supabaseLoading
  );

  const loadCompliance = useCallback(async (resolvedStudentId) => {
    if (!resolvedStudentId || !canFetch || !canEdit) return;
    const isCurrent = latestCompliance.begin();
    try {
      const params = new URLSearchParams();
      params.set('org_id', activeOrgId);
      params.set('student_id', resolvedStudentId);
      const data = await authenticatedFetch(`student-required-forms/compliance?${params}`, { session });
      if (!isCurrent()) return;
      setRequiredFormsCompliance(Array.isArray(data) ? data : []);
      setComplianceFailed(false);
    } catch (error) {
      if (!isCurrent()) return;
      // The page stays usable, and says that the missing forms are unknown.
      console.error('Failed to load required forms', error);
      setRequiredFormsCompliance([]);
      setComplianceFailed(true);
    }
  }, [activeOrgId, canEdit, canFetch, latestCompliance, session]);

  // Loads the student with the guardian. A refresh keeps the page and its open tab on screen, and a
  // failed refresh keeps the last loaded student. Returns the fresh student, or null.
  const loadStudent = useCallback(async () => {
    if (!canFetch) return null;
    const isCurrent = latestStudent.begin();
    setIsLoadingStudent(true);
    setStudentError(null);
    try {
      const fresh = await fetchStudentById(studentId, { orgId: activeOrgId, session });
      if (!isCurrent()) return null;
      setLoadedStudent(fresh);
      void loadCompliance(fresh?.id);
      return fresh;
    } catch (error) {
      if (!isCurrent()) return null;
      console.error('Failed to load student', error);
      setStudentError(error);
      return null;
    } finally {
      if (isCurrent()) setIsLoadingStudent(false);
    }
  }, [activeOrgId, canFetch, latestStudent, loadCompliance, session, studentId]);

  useEffect(() => {
    void loadStudent();
    return () => {
      latestStudent.cancel();
      latestCompliance.cancel();
    };
  }, [latestCompliance, latestStudent, loadStudent]);

  // The address moved to another student: nothing of the previous one stays open or on screen.
  useEffect(() => {
    setIsEditOpen(false);
    setIsOpeningEdit(false);
    setUpdateError('');
    setStatusChange(null);
    setRequiredFormsCompliance([]);
    setComplianceFailed(false);
  }, [studentId]);

  // Handle edit modal
  const handleStatusChanged = async (change) => {
    setStatusChange(change);
    reloadLessons();
    await loadStudent();
  };

  // The form always opens on fresh data: the page may have been open for hours.
  const handleOpenEdit = async () => {
    if (!student || !canEdit || isOpeningEdit) return;
    const isCurrent = latestStudent.begin();
    setIsOpeningEdit(true);
    try {
      const fresh = await fetchStudentById(studentId, { orgId: activeOrgId, session });
      if (!isCurrent()) return;
      setLoadedStudent(fresh);
      setStudentError(null);
      setUpdateError('');
      setIsEditOpen(true);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load student for edit', error);
      toast.apiError(error, { action: 'פתיחת עריכת תלמיד', fallback: 'טעינת פרטי התלמיד נכשלה. אפשר לנסות שוב.' });
    } finally {
      setIsOpeningEdit(false);
      setIsLoadingStudent(false);
    }
  };

  const handleCloseEdit = () => {
    if (!isUpdatingStudent) {
      setIsEditOpen(false);
      setUpdateError('');
    }
  };

  const handleUpdateStudent = async (payload) => {
    if (!payload?.id || !activeOrgId) return;
    setIsUpdatingStudent(true);
    setUpdateError('');

    try {
      const saved = await updateStudentFromForm(payload, { orgId: activeOrgId, session });
      setIsEditOpen(false);
      if (!saved) return;
      toast.success('פרטי התלמיד עודכנו');
      setStatusChange(saved.status_change || null);
      if (saved.status_change) reloadLessons();
      await loadStudent();
    } catch (error) {
      console.error('Failed to update student', error);
      const message = studentSaveErrorMessage(error) || resolveUserErrorMessage(error, 'עדכון פרטי התלמיד נכשל.');
      setUpdateError(message);
      toast.error(message);
    } finally {
      setIsUpdatingStudent(false);
    }
  };

  // Handle tab navigation
  const handleTabChange = (newTab) => {
    navigate(`/students/${studentId}/${newTab}`);
  };

  const tabs = [
    { key: 'overview', label: 'סקירה', content: <StudentOverviewTab key={lessonsVersion} student={student} /> },
    { key: 'schedule', label: 'לוח שיעורים', content: <StudentScheduleTab key={lessonsVersion} studentId={studentId} /> },
    // The audit log is open to admins and owners only (api/audit-log).
    ...(canViewAuditLog
      ? [{ key: 'history', label: 'היסטוריה', content: <StudentHistoryTab studentId={studentId} /> }]
      : []),
    {
      key: 'documents',
      label: 'מסמכים',
      content: (
        <StudentDocumentsTab
          student={student}
          session={session}
          orgId={activeOrgId}
          onRefresh={loadStudent}
        />
      ),
    },
    ...(canViewFinance
      ? [{ key: 'financial', label: 'כספים', content: <StudentFinancialTab studentId={studentId} student={student} /> }]
      : []),
    { key: 'forms', label: 'טפסים', content: <StudentFormsTab studentId={studentId} student={student} canEdit={canEdit} requiredFormsCompliance={requiredFormsCompliance} onComplianceRefresh={() => loadCompliance(studentId)} /> },
    ...(sessionReportsEnabled
      ? [{ key: 'reports', label: 'דוחות מפגשים', content: <StudentReportsTab studentId={studentId} /> }]
      : []),
  ];
  // An address of a tab this user does not have opens the overview.
  const activeTab = tabs.some((tab) => tab.key === tabParam) ? tabParam : 'overview';

  // Loading states
  if (!studentId) {
    return <div className="text-sm text-neutral-600">לא נבחר תלמיד להצגה.</div>;
  }

  if (supabaseLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-12">
        <Loader2 className="h-5 w-5 animate-spin" />
        <span>טוען...</span>
      </div>
    );
  }

  if (!session) {
    return <div className="text-sm text-amber-700">נדרשת התחברות כדי לצפות בפרטי תלמיד.</div>;
  }

  if (!activeOrg) {
    return <div className="text-sm text-amber-700">דרוש ארגון פעיל להצגת פרטי תלמיד.</div>;
  }

  if (!student && studentError) {
    return (
      <LoadFailedNotice
        message={studentError?.status === 404
          ? 'התלמיד לא נמצא.'
          : describeError(studentError, { fallback: 'טעינת פרטי התלמיד נכשלה.' }).message}
        error={studentError}
        onRetry={loadStudent}
        retrying={isLoadingStudent}
      />
    );
  }

  if (!student) {
    return (
      <div className="p-8 space-y-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <>
      <DetailTabsShell
        header={(
          <>
          <StudentHeader
            student={student}
            canEdit={canEdit}
            canViewBalance={canViewFinance}
            isUpdating={isUpdatingStudent || isOpeningEdit}
            onEdit={handleOpenEdit}
            onStatusChanged={handleStatusChanged}
            requiredFormsCompliance={requiredFormsCompliance}
          />
          {studentError ? (
            <RefreshFailedLine message="רענון פרטי התלמיד נכשל, ולכן ייתכן שהפרטים אינם עדכניים." onRetry={loadStudent} />
          ) : null}
          {complianceFailed ? (
            <RefreshFailedLine message="לא הצלחנו לבדוק אילו טפסי חובה חסרים." onRetry={() => loadCompliance(studentId)} />
          ) : null}
          </>
        )}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        tabs={tabs}
      />

      {/* Edit modal */}
      <EditStudentModal
        open={isEditOpen}
        student={student}
        isSubmitting={isUpdatingStudent}
        error={updateError}
        onClose={handleCloseEdit}
        onSubmit={handleUpdateStudent}
        orgId={activeOrgId}
        session={session}
        onSuspendSuccess={handleStatusChanged}
      />
      <ReturnFollowUpDialog statusChange={statusChange} onClose={() => setStatusChange(null)} onCreated={reloadLessons} />
    </>
  );
}
