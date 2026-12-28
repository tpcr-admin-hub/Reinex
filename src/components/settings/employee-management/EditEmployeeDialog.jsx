import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Briefcase, Calendar, Mail, Trash2, UserRound } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { employeeNumberProblems, employeeNumberRefusal } from './employee-number-errors.js';
import { authenticatedFetch } from '@/lib/api-client';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';

const DAYS_OF_WEEK = [
  { value: 0, label: 'ראשון', short: 'א' },
  { value: 1, label: 'שני', short: 'ב' },
  { value: 2, label: 'שלישי', short: 'ג' },
  { value: 3, label: 'רביעי', short: 'ד' },
  { value: 4, label: 'חמישי', short: 'ה' },
  { value: 5, label: 'שישי', short: 'ו' },
  { value: 6, label: 'שבת', short: 'ש' },
];

function deriveEmployeeType(employee) {
  if (employee?.employee_type) {
    return employee.employee_type;
  }
  if (employee?.instructor_profile || (employee?.service_capabilities || []).length > 0) {
    return 'instructor';
  }
  return 'office';
}

function buildInitialState(employee) {
  const employeeType = deriveEmployeeType(employee);
  return {
    employeeId: employee?.employee_id || '',
    identityNumber: employee?.identity_number || '',
    employeeType,
    sourceType: employeeType,
    firstName: employee?.first_name || '',
    middleName: employee?.middle_name || '',
    lastName: employee?.last_name || '',
    email: employee?.email || '',
    phone: employee?.phone || '',
    startDate: employee?.start_date || '',
    endDate: employee?.end_date || '',
    employmentScope: employee?.employment_scope || '',
    notes: employee?.notes || '',
    officeWorkingDays: Array.isArray(employee?.working_days) ? employee.working_days : [],
    conversionBreakTimeMinutes: employee?.instructor_profile?.break_time_minutes ?? '',
    conversionCapabilities: Array.isArray(employee?.service_capabilities)
      ? employee.service_capabilities.map((capability) => ({
          service_id: capability.service_id,
          max_students: capability.max_students ?? 1,
          availability_windows: Array.isArray(capability?.availability_windows) ? capability.availability_windows : [],
          metadata: capability.metadata || {},
        }))
      : [],
  };
}

function Section({ title, icon: Icon, description, children }) {
  return (
    <section className="space-y-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          {description ? <p className="text-xs text-slate-500">{description}</p> : null}
        </div>
        {Icon ? (
          <div className="rounded-xl bg-white p-2 text-slate-600 shadow-sm">
            <Icon className="h-4 w-4" />
          </div>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function WorkingDaysPicker({ value, onToggle, disabled }) {
  return (
    <div className="flex flex-wrap gap-2">
      {DAYS_OF_WEEK.map((day) => {
        const active = value.includes(day.value);
        return (
          <button
            key={day.value}
            type="button"
            onClick={() => onToggle(day.value)}
            disabled={disabled}
            className={`min-w-[3rem] rounded-xl border px-3 py-2 text-sm transition ${
              active
                ? 'border-blue-600 bg-blue-600 text-white'
                : 'border-slate-200 bg-white text-slate-700'
            } ${disabled ? 'cursor-not-allowed opacity-50' : 'hover:border-blue-300'}`}
          >
            <div className="font-semibold">{day.short}</div>
            <div className="text-[11px] opacity-80">{day.label}</div>
          </button>
        );
      })}
    </div>
  );
}

function getServiceName(services, serviceId) {
  return services.find((service) => service.id === serviceId)?.name || 'שירות';
}

function getSelectableServices(services, capabilities, index) {
  const currentServiceId = capabilities[index]?.service_id || '';
  return services.filter((service) => {
    if (!service?.id) {
      return false;
    }
    const isCurrentSelection = service.id === currentServiceId;
    const assignedElsewhere = capabilities.some(
      (capability, capabilityIndex) => capabilityIndex !== index && capability.service_id === service.id
    );
    if (assignedElsewhere) {
      return false;
    }
    if (service?.is_active === false && !isCurrentSelection) {
      return false;
    }
    return true;
  });
}

export default function EditEmployeeDialog({
  open,
  onOpenChange,
  employee,
  orgId,
  session,
  availableServices = [],
  canSetOffice = false,
  accountRole = '',
  onSaved,
}) {
  const [form, setForm] = useState(() => buildInitialState(employee));
  const [isSaving, setIsSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});

  const [openedForm, setOpenedForm] = useState(form);
  // Filled when the window opens; a refresh of the list behind it does not replace what was typed.
  const openedFor = useRef('');
  useEffect(() => {
    const nextFor = open ? employee?.id || '' : '';
    if (openedFor.current === nextFor) return;
    openedFor.current = nextFor;
    if (!nextFor) return;
    const initial = buildInitialState(employee);
    setForm(initial);
    setFieldErrors({});
    setOpenedForm(initial);
  }, [employee, open]);

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: open && JSON.stringify(form) !== JSON.stringify(openedForm),
    busy: isSaving,
    onClose: () => onOpenChange(false),
  });

  const isRoleConversion = useMemo(
    () => form.sourceType !== 'instructor' && form.employeeType === 'instructor',
    [form.employeeType, form.sourceType],
  );

  const updateField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => ({ ...prev, [key]: '' }));
  };

  const showFieldErrors = (errors) => {
    setFieldErrors(errors);
    document.getElementById(errors.identityNumber ? 'identity_number' : 'employee_id')?.focus();
  };

  const toggleOfficeWorkingDay = (dayValue) => {
    setForm((prev) => {
      const current = Array.isArray(prev.officeWorkingDays) ? prev.officeWorkingDays : [];
      const next = current.includes(dayValue)
        ? current.filter((item) => item !== dayValue)
        : [...current, dayValue].sort((a, b) => a - b);
      return { ...prev, officeWorkingDays: next };
    });
  };

  const addConversionCapability = () => {
    const existingIds = new Set(form.conversionCapabilities.map((capability) => capability.service_id).filter(Boolean));
    const hasUnselectedRow = form.conversionCapabilities.some((capability) => !capability.service_id);
    const remainingServices = availableServices.filter((service) => !existingIds.has(service.id));

    if (hasUnselectedRow) {
      toast.error('יש לבחור שירות בשורה הפתוחה לפני הוספת שורה נוספת.');
      return;
    }

    if (remainingServices.length === 0) {
      toast.error('כל השירותים הזמינים כבר הוגדרו.');
      return;
    }

    setForm((prev) => ({
      ...prev,
      conversionCapabilities: [
        ...prev.conversionCapabilities,
        {
          service_id: '',
          max_students: 1,
          availability_windows: [],
          metadata: {},
        },
      ],
    }));
  };

  const updateConversionCapability = (index, field, value) => {
    setForm((prev) => {
      const next = [...prev.conversionCapabilities];
      next[index] = { ...next[index], [field]: value };
      return { ...prev, conversionCapabilities: next };
    });
  };

  const removeConversionCapability = (index) => {
    setForm((prev) => ({
      ...prev,
      conversionCapabilities: prev.conversionCapabilities.filter((_, capabilityIndex) => capabilityIndex !== index),
    }));
  };

  const handleSave = async (event) => {
    event.preventDefault();
    if (!employee?.id) {
      return;
    }

    const problems = employeeNumberProblems(form);
    if (Object.keys(problems).length > 0) {
      showFieldErrors(problems);
      return;
    }

    if (isRoleConversion) {
      if (form.conversionCapabilities.length === 0) {
        toast.error('נדרש להגדיר לפחות שירות אחד לפני שינוי התפקיד.');
        return;
      }
      const hasDuplicateService = new Set(form.conversionCapabilities.map((capability) => capability.service_id)).size !== form.conversionCapabilities.length;
      if (hasDuplicateService || form.conversionCapabilities.some((capability) => !capability.service_id)) {
        toast.error('יש להשלים שירותים ייחודיים למדריך.');
        return;
      }
    }

    setIsSaving(true);
    try {
      const payload = {
        org_id: orgId,
        instructor_id: employee.id,
        employee_id: form.employeeId,
        identity_number: form.identityNumber || null,
        ...(canSetOffice || form.employeeType !== form.sourceType ? { employee_type: form.employeeType } : {}),
        first_name: form.firstName,
        middle_name: form.middleName || null,
        last_name: form.lastName || null,
        email: form.email || null,
        phone: form.phone || null,
        start_date: form.startDate || null,
        end_date: form.endDate || null,
        employment_scope: form.employmentScope || null,
        notes: form.notes || null,
      };

      payload.working_days = form.officeWorkingDays;

      if (isRoleConversion) {
        payload.break_time_minutes = form.conversionBreakTimeMinutes === '' ? null : Number(form.conversionBreakTimeMinutes);
        payload.service_capabilities = form.conversionCapabilities.map((capability) => ({
          service_id: capability.service_id,
          max_students: capability.max_students === '' ? 1 : Number(capability.max_students),
          availability_windows: Array.isArray(capability.availability_windows) ? capability.availability_windows : [],
        }));
      }

      await authenticatedFetch('instructors', {
        session,
        method: 'PUT',
        body: payload,
      });

      toast.success('פרטי העובד עודכנו.');
      onOpenChange(false);
      onSaved?.();
    } catch (error) {
      console.error('Failed to update employee', error);
      const refused = employeeNumberRefusal(error);
      if (refused) showFieldErrors(refused);
      else toast.apiError(error, { fallback: 'עדכון פרטי העובד נכשל.' });
    } finally {
      setIsSaving(false);
    }
  };

  const canAddMoreServices = form.conversionCapabilities.length < availableServices.length;

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>עריכת עובד</DialogTitle>
          <DialogDescription>
            ניהול פרטי בסיס וזמינות שבועית. שירותים וזמינות מדריך מנוהלים בנפרד, למעט המרה מודרכת ממשרד למדריך.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSave} className="space-y-4 py-2">
          <Section
            title="כרטיס עובד"
            icon={UserRound}
            description="שדות זהות ותיעוד בסיסי"
          >
            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="employee_id" className="text-xs text-slate-600">מספר עובד</Label>
                <Input id="employee_id" placeholder="ריק: מספר אוטומטי" value={form.employeeId} onChange={(e) => updateField('employeeId', e.target.value)} aria-invalid={Boolean(fieldErrors.employeeId)} disabled={isSaving} />
                {fieldErrors.employeeId ? <p role="alert" className="text-sm text-red-600">{fieldErrors.employeeId}</p> : null}
              </div>
              {/* A member always gives lessons, so there is nothing to choose (ROLE-10a). */}
              {(canSetOffice && accountRole !== 'member') || form.sourceType === 'office' ? (
              <div className="space-y-2">
                <Label className="text-xs text-slate-600">מעביר/ה שיעורים</Label>
                <Select
                  value={form.employeeType}
                  onValueChange={(value) => updateField('employeeType', value)}
                >
                  <SelectTrigger aria-label="מעביר/ה שיעורים">
                    <SelectValue placeholder="בחירה" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="instructor">כן</SelectItem>
                    {canSetOffice || form.sourceType === 'office' ? <SelectItem value="office">לא</SelectItem> : null}
                  </SelectContent>
                </Select>
              </div>
              ) : null}
              <div className="space-y-2">
                <Label htmlFor="start_date" className="text-xs text-slate-600">תאריך התחלה</Label>
                <Input id="start_date" type="date" value={form.startDate} onChange={(e) => updateField('startDate', e.target.value)} disabled={isSaving} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="end_date" className="text-xs text-slate-600">יום עבודה אחרון</Label>
                <Input id="end_date" type="date" min={form.startDate || undefined} value={form.endDate} onChange={(e) => updateField('endDate', e.target.value)} disabled={isSaving} />
              </div>
            </div>
            {isRoleConversion ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-xs text-amber-900">
                שינוי התפקיד למדריך יישמר רק לאחר השלמת השירותים הבסיסיים בחלק ההמרה שלמטה. את חלונות הזמינות לשירות מגדירים מיד לאחר מכן במסך השירותים והזמינות.
              </div>
            ) : null}
          </Section>

          <Section
            title="פרטים אישיים"
            icon={Mail}
            description="המידע שיופיע במערכת ובערוצי התקשורת"
          >
            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="first_name" className="text-xs text-slate-600">שם פרטי</Label>
                <Input id="first_name" value={form.firstName} onChange={(e) => updateField('firstName', e.target.value)} disabled={isSaving} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="middle_name" className="text-xs text-slate-600">שם אמצעי</Label>
                <Input id="middle_name" value={form.middleName} onChange={(e) => updateField('middleName', e.target.value)} disabled={isSaving} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="last_name" className="text-xs text-slate-600">שם משפחה</Label>
                <Input id="last_name" value={form.lastName} onChange={(e) => updateField('lastName', e.target.value)} disabled={isSaving} />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="identity_number" className="text-xs text-slate-600">תעודת זהות</Label>
                <Input id="identity_number" dir="ltr" inputMode="numeric" value={form.identityNumber} onChange={(e) => updateField('identityNumber', e.target.value)} aria-invalid={Boolean(fieldErrors.identityNumber)} disabled={isSaving} />
                {fieldErrors.identityNumber ? <p role="alert" className="text-sm text-red-600">{fieldErrors.identityNumber}</p> : null}
              </div>
              <div className="space-y-2">
                <Label htmlFor="email" className="text-xs text-slate-600">דוא״ל</Label>
                <Input id="email" dir="ltr" value={form.email} onChange={(e) => updateField('email', e.target.value)} disabled={isSaving} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="phone" className="text-xs text-slate-600">טלפון</Label>
                <Input id="phone" dir="ltr" value={form.phone} onChange={(e) => updateField('phone', e.target.value)} disabled={isSaving} />
              </div>
            </div>
          </Section>

          <Section
            title="פרטי העסקה"
            icon={Calendar}
            description="היקף העסקה וימי עבודה שבועיים. ימי העבודה קובעים לפי איזו טבלה מחושבת החופשה."
          >
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label className="text-xs text-slate-600">היקף העסקה</Label>
                <Select value={form.employmentScope || ''} onValueChange={(value) => updateField('employmentScope', value)} disabled={isSaving}>
                  <SelectTrigger id="employment_scope">
                    <SelectValue placeholder="בחירת היקף" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="משרה מלאה">משרה מלאה</SelectItem>
                    <SelectItem value="75% משרה">75% משרה</SelectItem>
                    <SelectItem value="חצי משרה">חצי משרה</SelectItem>
                    <SelectItem value="25% משרה">25% משרה</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <span className="text-xs text-slate-600">תעריף / משכורת</span>
                <p className="rounded-md border border-dashed border-slate-200 px-3 py-2 text-xs text-slate-500">
                  נקבעים בלשונית פיננסים, עם התאריך שממנו הם חלים.
                </p>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <span className="text-xs text-slate-600">ימי חופשה</span>
                <p className="rounded-md border border-dashed border-slate-200 px-3 py-2 text-xs text-slate-500">
                  נקבעים בלשונית נוכחות, ליד יתרת החופשה.
                </p>
              </div>
              <div className="space-y-2">
                <span className="text-xs text-slate-600">תשלום חופשה</span>
                <p className="rounded-md border border-dashed border-slate-200 px-3 py-2 text-xs text-slate-500">
                  השיטה וערך היום נקבעים בלשונית פיננסים.
                </p>
              </div>
            </div>

            <div className="space-y-3">
              <div className="text-xs font-medium text-slate-600">ימי עבודה שבועיים</div>
              <WorkingDaysPicker value={form.officeWorkingDays} onToggle={toggleOfficeWorkingDay} disabled={isSaving} />
            </div>
          </Section>

          {isRoleConversion ? (
            <Section
              title="שירותים למי שמעביר/ה שיעורים"
              icon={Briefcase}
              description="יש להוסיף שירותים. זמינות לפי שירות מוגדרת לאחר ההמרה במסך השירותים והזמינות."
            >
              <div className="space-y-2">
                <Label htmlFor="break_time_minutes" className="text-xs text-slate-600">משך הפסקה בין שיעורים (דקות)</Label>
                <Input
                  id="break_time_minutes"
                  type="number"
                  min="0"
                  step="5"
                  value={form.conversionBreakTimeMinutes}
                  onChange={(e) => updateField('conversionBreakTimeMinutes', e.target.value)}
                  disabled={isSaving}
                />
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-medium text-slate-600">שירותים שהמדריך יכול לספק</div>
                  <Badge variant="outline" className="rounded-full px-3 py-1 text-xs">
                    {form.conversionCapabilities.length} שירותים
                  </Badge>
                </div>

                {form.conversionCapabilities.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 bg-white px-3 py-3 text-xs text-slate-500">
                    נדרש לפחות שירות אחד כדי להשלים את ההמרה למדריך. לאחר השמירה יש להגדיר זמינות לפי שירות.
                  </div>
                ) : null}

                <div className="space-y-3">
                  {form.conversionCapabilities.map((capability, index) => (
                    <div key={`${capability.service_id || 'new'}-${index}`} className="rounded-2xl border border-slate-200 bg-white px-3 py-3">
                      <div className="mb-3 flex items-start justify-between gap-2">
                        <div className="min-w-0 text-sm font-semibold text-slate-900">
                          {capability.service_id ? getServiceName(availableServices, capability.service_id) : 'שירות חדש'}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => removeConversionCapability(index)}
                              aria-label="הסרת השירות"
                          disabled={isSaving}
                          className="text-destructive hover:text-destructive"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>

                      <div className="grid gap-3 md:grid-cols-3">
                        <div className="space-y-2">
                          <Label className="text-xs text-slate-600">שירות</Label>
                          <Select
                            value={capability.service_id || undefined}
                            onValueChange={(value) => updateConversionCapability(index, 'service_id', value)}
                          >
                            <SelectTrigger aria-label="שירות">
                              <SelectValue placeholder="בחירת שירות" />
                            </SelectTrigger>
                            <SelectContent>
                              {getSelectableServices(availableServices, form.conversionCapabilities, index).map((service) => (
                                <SelectItem key={service.id} value={service.id}>
                                  {service.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <div className="text-[11px] text-slate-500">
                            כמה תלמידים אפשר לשבץ בשיעור אחד בשירות הזה.
                          </div>
                        </div>
                        <div className="space-y-2">
                          <Label className="text-xs text-slate-600">מספר תלמידים מקסימלי</Label>
                          <Input aria-label="מספר תלמידים מקסימלי"
                            type="number"
                            min="1"
                            value={capability.max_students}
                            onChange={(e) => updateConversionCapability(index, 'max_students', e.target.value)}
                            disabled={isSaving}
                          />
                        </div>
                      </div>

                      {capability.service_id ? (
                        <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-600">
                          התעריף לשירות הזה ייקבע בלשונית פיננסים אחרי ההמרה.
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>

                {canAddMoreServices ? (
                  <Button type="button" variant="outline" onClick={addConversionCapability} disabled={isSaving}>
                    הוספת שירות
                  </Button>
                ) : null}
              </div>
            </Section>
          ) : null}

          <Section title="הערות פנימיות" icon={Mail} description="מידע תפעולי פנימי עבור הארגון">
            <Textarea
              value={form.notes}
              onChange={(e) => updateField('notes', e.target.value)}
              disabled={isSaving}
              className="min-h-[110px]"
            />
          </Section>

          <div className="flex justify-end gap-2 border-t pt-4">
            <Button type="submit" disabled={isSaving}>
              {isSaving ? 'שומרים...' : 'שמירת השינויים'}
            </Button>
            <Button type="button" variant="outline" onClick={requestClose} disabled={isSaving}>
              ביטול
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    {discardDialog}
    </>
  );
}
