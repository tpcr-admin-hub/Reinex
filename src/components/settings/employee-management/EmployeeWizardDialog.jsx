import TeachesChoice from './TeachesChoice.jsx';
import { employeeNumberProblems, employeeNumberRefusal } from './employee-number-errors.js';
import { publicErrorCode } from '@/lib/error-support.js';
import React, { useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { TextField } from '@/components/ui/forms-ui';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { UserPlus, Mail, ArrowRight, ArrowLeft } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { authenticatedFetch } from '@/lib/api-client';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';

const STEPS = {
  DETAILS: 'details',
  INVITE_OPTION: 'invite_option',
  EMAIL: 'email',
};

const EMPTY_FORM = { employeeId: '', identityNumber: '', role: 'member', teaches: null, firstName: '', lastName: '', email: '', phone: '', startDate: '' };

export default function EmployeeWizardDialog({ open, onOpenChange, canAddOffice = false, orgId, session, onSuccess }) {
  const [step, setStep] = useState(STEPS.DETAILS);
  const [formData, setFormData] = useState(EMPTY_FORM);
  // What is wrong with a field is written under it, not in a message over the dialog.
  const [fieldErrors, setFieldErrors] = useState({});
  const [inviteEmail, setInviteEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createdEmployeeId, setCreatedEmployeeId] = useState(null);
  const [pendingInviteConflict, setPendingInviteConflict] = useState(null);

  const handleReset = () => {
    setStep(STEPS.DETAILS);
    setFormData(EMPTY_FORM);
    setFieldErrors({});
    setInviteEmail('');
    setCreatedEmployeeId(null);
    setPendingInviteConflict(null);
  };

  const closeAndReset = () => {
    onOpenChange(false);
    handleReset();
  };

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: open && !createdEmployeeId && Object.keys(EMPTY_FORM).some((field) => formData[field] !== EMPTY_FORM[field]),
    busy: isSubmitting,
    onClose: () => {
      if (createdEmployeeId) onSuccess?.(createdEmployeeId);
      closeAndReset();
    },
  });

  const handleChange = (field) => (e) => {
    setFormData(prev => ({ ...prev, [field]: e.target.value }));
    setFieldErrors((prev) => ({ ...prev, [field]: '' }));
  };

  const showFieldErrors = (errors) => {
    setFieldErrors(errors);
    document.getElementById(Object.keys(errors)[0])?.focus();
  };

  const handleCreateEmployee = async () => {
    const problems = {
      ...(formData.firstName.trim() ? {} : { firstName: 'שם פרטי הוא שדה חובה.' }),
      ...(formData.role === 'office' && formData.teaches === null ? { teaches: 'יש לבחור אם העובד/ת מעביר/ה שיעורים.' } : {}),
      ...employeeNumberProblems(formData),
    };
    if (Object.keys(problems).length > 0) {
      showFieldErrors(problems);
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await authenticatedFetch('instructors', {
        session,
        method: 'POST',
        body: {
          org_id: orgId,
          employee_id: formData.employeeId.trim() || undefined,
          identity_number: formData.identityNumber.trim() || undefined,
          employee_type: formData.role === 'office' && !formData.teaches ? 'office' : 'instructor',
          first_name: formData.firstName.trim(),
          last_name: formData.lastName.trim() || undefined,
          email: formData.email.trim() || undefined,
          phone: formData.phone.trim() || undefined,
          start_date: formData.startDate || undefined,
        },
      });

      setCreatedEmployeeId(result.id);
      setInviteEmail(formData.email.trim());
      toast.success('העובד נוצר בהצלחה.');
      setStep(STEPS.INVITE_OPTION);
    } catch (error) {
      console.error('Failed to create employee', error);
      const refused = employeeNumberRefusal(error);
      if (refused) showFieldErrors(refused);
      else toast.apiError(error, { fallback: 'יצירת העובד נכשלה.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSendInvitation = async ({ resendPending = false } = {}) => {
    if (!inviteEmail.trim()) {
      toast.error('נא להזין כתובת דוא"ל.');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await authenticatedFetch('instructors-link-user', {
        session,
        method: 'POST',
        body: {
          org_id: orgId,
          instructor_id: createdEmployeeId,
          email: inviteEmail.trim(),
          role: formData.role,
          resend_pending: resendPending,
        },
      });
      if (result?.user_exists) {
        toast.success(resendPending
          ? 'ההזמנה חודשה. למשתמש כבר יש חשבון והוא יכול להתחבר כדי לאשר אותה.'
          : 'ההזמנה נוצרה. למשתמש כבר יש חשבון והוא יכול להתחבר כדי לאשר אותה.');
      } else {
        toast.success(resendPending ? 'ההזמנה נשלחה מחדש בהצלחה.' : 'ההזמנה נשלחה בהצלחה.');
      }
      setPendingInviteConflict(null);
      closeAndReset();
      if (onSuccess) onSuccess(createdEmployeeId);
    } catch (error) {
      console.error('Failed to send invitation', error);
      if (publicErrorCode(error) === 'invitation_already_pending') {
        setPendingInviteConflict({
          email: inviteEmail.trim(),
          expiresAt: error?.data?.expires_at || null,
        });
      } else {
        toast.apiError(error, { fallback: 'שליחת ההזמנה נכשלה.' });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSkipInvitation = () => {
    closeAndReset();
    if (onSuccess) onSuccess(createdEmployeeId);
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogContent className="sm:max-w-md">
        {step === STEPS.DETAILS && (
          <>
            <DialogHeader>
              <DialogTitle>{canAddOffice ? 'יצירת עובד חדש' : 'הוספת מדריך/ה'}</DialogTitle>
              <DialogDescription>
                הפרטים הבסיסיים של העובד/ת. הזמנה למערכת נשלחת בשלב הבא.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={(e) => { e.preventDefault(); handleCreateEmployee(); }} className="space-y-4 py-2">

              {/* Office staff are added by an admin; for the office every new employee is an instructor. */}
              {canAddOffice ? (
              <div className="space-y-2">
                <Label className="text-end">הרשאה במערכת</Label>
                <Select
                  value={formData.role}
                  onValueChange={(value) => { setFormData(prev => ({ ...prev, role: value, teaches: null })); setFieldErrors((prev) => ({ ...prev, teaches: '' })); }}
                >
                  <SelectTrigger aria-label="הרשאה במערכת">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="member">הדרכה</SelectItem>
                    <SelectItem value="office">משרד</SelectItem>
                  </SelectContent>
                </Select>
                {formData.role === 'office' ? (
                  <TeachesChoice value={formData.teaches} onChange={(teaches) => { setFormData((prev) => ({ ...prev, teaches })); setFieldErrors((prev) => ({ ...prev, teaches: '' })); }} disabled={isSubmitting} />
                ) : null}
                {fieldErrors.teaches ? <p role="alert" className="text-sm text-red-600">{fieldErrors.teaches}</p> : null}
              </div>
              ) : null}
              
              <div className="grid grid-cols-2 gap-4">
                <TextField
                  id="firstName"
                  label="שם פרטי"
                  value={formData.firstName}
                  onChange={handleChange('firstName')}
                  error={fieldErrors.firstName}
                  required
                  disabled={isSubmitting}
                />
                <TextField
                  id="lastName"
                  label="שם משפחה"
                  value={formData.lastName}
                  onChange={handleChange('lastName')}
                  disabled={isSubmitting}
                />
              </div>
              
              <div className="grid grid-cols-2 gap-4">
                <TextField
                  id="identityNumber"
                  label="תעודת זהות (אופציונלי)"
                  value={formData.identityNumber}
                  onChange={handleChange('identityNumber')}
                  error={fieldErrors.identityNumber}
                  disabled={isSubmitting}
                  inputMode="numeric"
                  dir="ltr"
                />
                <TextField
                  id="employeeId"
                  label="מספר עובד (אופציונלי)"
                  value={formData.employeeId}
                  onChange={handleChange('employeeId')}
                  error={fieldErrors.employeeId}
                  placeholder="אוטומטי"
                  disabled={isSubmitting}
                />
              </div>

              <TextField
                id="email"
                label='דוא"ל (אופציונלי)'
                type="email"
                value={formData.email}
                onChange={handleChange('email')}
                disabled={isSubmitting}
                dir="ltr"
              />
              
              <TextField
                id="phone"
                label="טלפון (אופציונלי)"
                type="tel"
                value={formData.phone}
                onChange={handleChange('phone')}
                disabled={isSubmitting}
                dir="ltr"
              />

              <div className="space-y-2">
                <Label htmlFor="startDate">תאריך התחלה (אופציונלי)</Label>
                <Input
                  id="startDate"
                  type="date"
                  value={formData.startDate}
                  onChange={(e) => setFormData(prev => ({ ...prev, startDate: e.target.value }))}
                  disabled={isSubmitting}
                />
              </div>

              <DialogFooter className="sm:justify-start">
                <div className="flex justify-end gap-2 w-full">
                  <Button type="submit" disabled={isSubmitting}>
                    {isSubmitting ? (
                      <>
                        <span className="animate-spin me-2">⏳</span>
                        יוצרים...
                      </>
                    ) : (
                      <>
                        הבא
                        <ArrowLeft className="ms-2 h-4 w-4" />
                      </>
                    )}
                  </Button>
                  <Button type="button" variant="outline" onClick={requestClose} disabled={isSubmitting}>
                    ביטול
                  </Button>
                </div>
              </DialogFooter>
            </form>
          </>
        )}

        {step === STEPS.INVITE_OPTION && (
          <>
            <DialogHeader>
              <DialogTitle>האם להזמין את העובד למערכת?</DialogTitle>
              <DialogDescription>
                כרטיס העובד נוצר. אפשר לשלוח עכשיו הזמנה למערכת, או להמשיך בלי הזמנה.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-6">
              <Button
                onClick={() => setStep(STEPS.EMAIL)}
                className="w-full h-auto py-4 flex items-center justify-between"
                variant="outline"
              >
                <div className="flex items-center gap-3">
                  <Mail className="h-5 w-5" />
                  <div className="text-end">
                    <div className="font-semibold">שליחת הזמנה למשתמש</div>
                    <div className="text-xs text-muted-foreground">העובד יוכל להתחבר למערכת</div>
                  </div>
                </div>
                <ArrowLeft className="h-4 w-4" />
              </Button>

              <Button
                onClick={handleSkipInvitation}
                className="w-full h-auto py-4 flex items-center justify-between"
                variant="outline"
              >
                <div className="flex items-center gap-3">
                  <UserPlus className="h-5 w-5" />
                  <div className="text-end">
                    <div className="font-semibold">המשך ללא הזמנה</div>
                    <div className="text-xs text-muted-foreground">ניהול עובד ידני בלבד</div>
                  </div>
                </div>
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </div>
          </>
        )}

        {step === STEPS.EMAIL && (
          <>
            <DialogHeader>
              <DialogTitle>שליחת הזמנה למשתמש</DialogTitle>
              <DialogDescription>
                לכתובת הזו תישלח הזמנה להצטרף לארגון במערכת.
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={(e) => { e.preventDefault(); handleSendInvitation(); }} className="space-y-4 py-4">
              <TextField
                id="inviteEmail"
                label='כתובת דוא"ל'
                type="email"
                value={inviteEmail}
                onChange={(e) => {
                  setInviteEmail(e.target.value);
                  setPendingInviteConflict(null);
                }}
                required
                disabled={isSubmitting}
                dir="ltr"
              />
              {pendingInviteConflict ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 text-end">
                  כבר קיימת הזמנה פעילה לכתובת הזו. אפשר לשלוח הזמנה חדשה שתבטל את הקישור הקודם.
                </div>
              ) : null}

              <DialogFooter className="sm:justify-start">
                <div className="flex justify-end gap-2 w-full">
                  <Button type="submit" disabled={isSubmitting}>
                    {isSubmitting ? (
                      <>
                        <span className="animate-spin me-2">⏳</span>
                        שולחים...
                      </>
                    ) : (
                      <>
                        <Mail className="me-2 h-4 w-4" />
                        שליחת ההזמנה
                      </>
                    )}
                  </Button>
                  {pendingInviteConflict ? (
                    <Button type="button" variant="secondary" onClick={() => handleSendInvitation({ resendPending: true })} disabled={isSubmitting}>
                      שליחה מחדש
                    </Button>
                  ) : null}
                  <Button type="button" variant="outline" onClick={() => setStep(STEPS.INVITE_OPTION)} disabled={isSubmitting}>
                    <ArrowRight className="ms-2 h-4 w-4" />
                    חזרה
                  </Button>
                </div>
              </DialogFooter>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
    {discardDialog}
    </>
  );
}
