import React, { useEffect, useRef, useState } from 'react';
import { Loader2, UserPlus } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { Label } from '@/components/ui/label.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.jsx';
import SafetyNoteField from './SafetyNoteField.jsx';
import { birthDateError } from '@/features/students/utils/birth-date-error.js';
import { authenticatedFetch } from '@/lib/api-client.js';
import { resolveApiErrorMessage } from '@/lib/error-support.js';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';

const INITIAL_FORM = {
  firstName: '',
  middleName: '',
  lastName: '',
  identityNumber: '',
  dateOfBirth: '',
  phone: '',
  email: '',
  defaultNotificationMethod: 'whatsapp',
  safetyNote: '',
};

function formOf(client) {
  if (!client) return INITIAL_FORM;
  return {
    firstName: client.first_name || '',
    middleName: client.middle_name || '',
    lastName: client.last_name || '',
    identityNumber: client.identity_number || '',
    dateOfBirth: client.date_of_birth || '',
    phone: client.phone || '',
    email: client.email || '',
    defaultNotificationMethod: client.default_notification_method || 'whatsapp',
    safetyNote: client.safety_note || '',
  };
}

export default function CreateClientProfileDialog({
  open,
  onOpenChange,
  session,
  orgId,
  onSuccess,
  mode = 'create',
  clientProfileId = '',
  initialValues = null,
  createdFrom = 'ui',
  title = 'הוספת לקוח/ה חד-פעמי/ת',
  description = 'יוצרים כרטיס לקוח/ה שניתן לשייך לשיעורים חד-פעמיים, לטפסים ולהיסטוריה, בלי לפתוח כרטיס תלמיד/ה.',
}) {
  const [formData, setFormData] = useState(INITIAL_FORM);
  const [openedForm, setOpenedForm] = useState(INITIAL_FORM);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const isEditMode = mode === 'edit';

  // Filled when the window opens; a refresh of the page behind it does not replace what was typed.
  const openedFor = useRef('');
  useEffect(() => {
    const nextFor = open ? (isEditMode && clientProfileId) || 'new' : '';
    if (openedFor.current === nextFor) return;
    openedFor.current = nextFor;
    setError('');
    setIsSubmitting(false);
    if (!nextFor) return;
    const initial = formOf(isEditMode ? initialValues : null);
    setFormData(initial);
    setOpenedForm(initial);
  }, [clientProfileId, initialValues, isEditMode, open]);

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: open && JSON.stringify(formData) !== JSON.stringify(openedForm),
    busy: isSubmitting,
    onClose: () => onOpenChange(false),
  });

  const handleChange = (field) => (event) => {
    setFormData((prev) => ({ ...prev, [field]: event.target.value }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    if (!orgId) {
      setError('ארגון לא זמין כרגע.');
      return;
    }
    if (!formData.firstName.trim()) {
      setError('יש להזין שם פרטי.');
      return;
    }
    if (!formData.lastName.trim()) {
      setError('יש להזין שם משפחה.');
      return;
    }
    const birthDateProblem = birthDateError(formData.dateOfBirth);
    if (birthDateProblem) {
      setError(birthDateProblem);
      return;
    }
    if (!formData.phone.trim() && !formData.email.trim()) {
      setError('יש להזין טלפון או אימייל.');
      return;
    }

    setIsSubmitting(true);
    try {
      const body = {
        org_id: orgId,
        first_name: formData.firstName.trim(),
        middle_name: formData.middleName.trim() || null,
        last_name: formData.lastName.trim(),
        identity_number: formData.identityNumber.trim() || null,
        date_of_birth: formData.dateOfBirth || null,
        phone: formData.phone.trim() || null,
        email: formData.email.trim() || null,
        default_notification_method: formData.defaultNotificationMethod,
        safety_note: formData.safetyNote.trim() || null,
      };

      const payload = isEditMode
        ? await authenticatedFetch(`client-profiles/${clientProfileId}`, {
          session,
          method: 'PATCH',
          body,
        })
        : await authenticatedFetch('client-profiles', {
          session,
          method: 'POST',
          body: {
            ...body,
            created_from: createdFrom,
          },
        });

      if (isEditMode) {
        toast.success('כרטיס הלקוח/ה עודכן.');
      } else {
        toast.success(payload?.action === 'created' ? 'כרטיס הלקוח/ה נוצר.' : 'נמצא כרטיס קיים והשתמשנו בו.');
      }
      onSuccess?.(payload);
      onOpenChange(false);
    } catch (submitError) {
      const fallback = isEditMode ? 'עדכון הלקוח/ה נכשל.' : 'יצירת הלקוח/ה נכשלה.';
      setError(resolveApiErrorMessage(submitError, fallback));
      toast.apiError(submitError, { fallback });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {error ? (
            <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </div>
          ) : null}

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="client-first-name">שם פרטי *</Label>
              <Input
                id="client-first-name"
                value={formData.firstName}
                onChange={handleChange('firstName')}
                disabled={isSubmitting}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-last-name">שם משפחה *</Label>
              <Input
                id="client-last-name"
                value={formData.lastName}
                onChange={handleChange('lastName')}
                disabled={isSubmitting}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-middle-name">שם אמצעי</Label>
              <Input
                id="client-middle-name"
                value={formData.middleName}
                onChange={handleChange('middleName')}
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-identity-number">תעודת זהות</Label>
              <Input
                id="client-identity-number"
                value={formData.identityNumber}
                onChange={handleChange('identityNumber')}
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-birth-date">תאריך לידה</Label>
              <Input
                id="client-birth-date"
                type="date"
                value={formData.dateOfBirth}
                onChange={handleChange('dateOfBirth')}
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-phone">טלפון (או אימייל)</Label>
              <Input
                id="client-phone"
                value={formData.phone}
                onChange={handleChange('phone')}
                disabled={isSubmitting}
                dir="ltr"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-email">אימייל (או טלפון)</Label>
              <Input
                id="client-email"
                type="email"
                value={formData.email}
                onChange={handleChange('email')}
                disabled={isSubmitting}
                dir="ltr"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="client-notification-method">אמצעי קשר מועדף</Label>
              <Select
                value={formData.defaultNotificationMethod}
                onValueChange={(value) => setFormData((prev) => ({ ...prev, defaultNotificationMethod: value }))}
                disabled={isSubmitting}
              >
                <SelectTrigger id="client-notification-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="whatsapp">וואטסאפ</SelectItem>
                  <SelectItem value="email">אימייל</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <SafetyNoteField
            id="client-safety-note"
            value={formData.safetyNote}
            onChange={(safetyNote) => setFormData((prev) => ({ ...prev, safetyNote }))}
            orgId={orgId}
            clientProfileId={isEditMode ? clientProfileId : ''}
            disabled={isSubmitting}
          />

          <DialogFooter className="sm:justify-start">
            <div className="flex w-full gap-2 max-sm:[&>button]:flex-1 sm:justify-end">
              <Button type="submit" disabled={isSubmitting} className="gap-2">
                {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
                {isEditMode ? 'שמירת השינויים' : 'הוספת לקוח/ה'}
              </Button>
              <Button type="button" variant="outline" disabled={isSubmitting} onClick={requestClose}>
                ביטול
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {discardDialog}
    </>
  );
}
