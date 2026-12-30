import { guardianRelationshipLabel } from '@/lib/guardian-relationship.js';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Phone, MessageCircle, Mail } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { useStudentTags } from '@/features/students/hooks/useStudentTags.js';
import { normalizeFormDeliveryPhone } from '@/features/forms/lib/delivery-contact.js';
import { authenticatedFetch } from '@/lib/api-client.js';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { describeUnmarkedIncluded } from '@/features/finance/lib/wallet-statement.js';
import { coerceAgorot, formatCurrency } from '@/lib/currency.js';
import { isAdminOrOffice, normalizeMembershipRole } from '@/features/students/utils/endpoints.js';
import { ageOn } from '@/lib/birth-date.js';
import { formatDateKey } from '@/lib/date-key-format.js';
import { addDays, diffDays, localDateKey, todayKey } from '@/lib/local-time.js';

const DAY_NAMES_HE = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const DAY_NAME_TO_INDEX = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

function formatDayOfWeek(dayToken) {
  if (dayToken == null) return '';
  const idx = Number(dayToken);
  if (idx >= 0 && idx < DAY_NAMES_HE.length) return `יום ${DAY_NAMES_HE[idx]}`;
  const lower = String(dayToken).toLowerCase();
  if (lower in DAY_NAME_TO_INDEX) {
    return `יום ${DAY_NAMES_HE[DAY_NAME_TO_INDEX[lower]]}`;
  }
  return String(dayToken);
}

function formatTemplateTime(timeValue) {
  if (!timeValue) return '—';
  const timeString = String(timeValue);
  return timeString.length >= 5 ? timeString.slice(0, 5) : timeString;
}

function getInstructorFullName(item) {
  const instructor = item?.instructor || item?.Employees;
  if (!instructor) return '—';
  if (instructor.full_name) return instructor.full_name;
  const fromParts = [instructor.first_name, instructor.last_name].filter(Boolean).join(' ').trim();
  if (fromParts) return fromParts;
  if (instructor.name) return instructor.name;
  return '—';
}

function getServiceName(item) {
  return item?.service?.service_name || item?.service?.name || item?.Services?.name || item?.lesson_name || 'שיעור';
}

function getRangeDates(daysForward) {
  const startDate = todayKey();
  return {
    startDate,
    endDate: addDays(startDate, daysForward),
  };
}

function resolvePreferredContact(student, guardian) {
  const preference = String(student?.default_notification_method || '').trim().toLowerCase();
  const guardianPhone = normalizeFormDeliveryPhone(guardian?.phone);
  const emailValue = student?.email || guardian?.email || '';

  if (preference === 'email' && emailValue) {
    return {
      href: `mailto:${emailValue}`,
      label: 'אימייל',
      icon: Mail,
    };
  }

  if (guardianPhone) {
    return {
      href: `https://wa.me/${guardianPhone}`,
      label: 'WhatsApp',
      icon: MessageCircle,
      external: true,
    };
  }

  if (emailValue) {
    return {
      href: `mailto:${emailValue}`,
      label: 'אימייל',
      icon: Mail,
    };
  }

  return null;
}

function formatDateTime(isoString) {
  if (!isoString) return '';
  try {
    const date = new Date(isoString);
    return date.toLocaleString('he-IL', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return isoString;
  }
}

function formatRelativeTime(isoString) {
  if (!isoString) return null;
  const now = new Date();
  const target = new Date(isoString);
  const diffMs = target - now;
  if (diffMs < 0) return null;
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours < 1) return 'בקרוב';
  // Calendar days, not blocks of 24 hours: a lesson in 47 hours is not tomorrow.
  const days = diffDays(todayKey(), localDateKey(isoString));
  if (days === 1) return 'מחר';
  if (days === 2) return 'בעוד יומיים';
  if (days < 1) return hours === 1 ? 'בעוד שעה' : hours === 2 ? 'בעוד שעתיים' : `בעוד ${hours} שעות`;
  return `בעוד ${days} ימים`;
}

function getGuardianInitials(guardian) {
  const first = guardian?.first_name?.[0] || '';
  const last = guardian?.last_name?.[0] || '';
  return (first + last) || '?';
}

function getGuardianName(guardian) {
  if (!guardian) return '';
  return [guardian.first_name, guardian.last_name].filter(Boolean).join(' ');
}

const NOTIFICATION_METHOD_HE = { whatsapp: 'WhatsApp', email: 'אימייל' };

function CardSpinner() {
  return (
    <div className="flex items-center justify-center py-6" role="status">
      <Loader2 className="h-5 w-5 animate-spin text-neutral-400" aria-hidden="true" />
      <span className="sr-only">טוענים...</span>
    </div>
  );
}

export default function StudentOverviewTab({ student }) {
  const { session } = useSupabase();
  const { activeOrg } = useOrg();
  
  const [lessonTemplates, setLessonTemplates] = useState([]);
  const [nextLesson, setNextLesson] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [billingSnapshot, setBillingSnapshot] = useState(null);
  const [isBillingLoading, setIsBillingLoading] = useState(false);
  const [billingError, setBillingError] = useState(null);
  const latestLessons = useLatestRequest();
  const latestBilling = useLatestRequest();
  const { tagOptions, loadTags } = useStudentTags();

  const activeOrgId = activeOrg?.id;
  const membershipRole = normalizeMembershipRole(activeOrg?.membership?.role);
  const canViewBilling = isAdminOrOffice(membershipRole);
  const studentId = student?.id;
  const guardian = student?.guardian;
  const preferredContact = useMemo(() => resolvePreferredContact(student, guardian), [student, guardian]);

  const loadLessons = useCallback(async () => {
    if (!studentId || !activeOrgId) return;
    const isCurrent = latestLessons.begin();
    setIsLoading(true);
    setError(null);
    try {
      const { startDate, endDate } = getRangeDates(14);
      const params = { org_id: activeOrgId, student_id: studentId };
      const [templates, instances] = await Promise.all([
        authenticatedFetch('lesson-templates', { session, params }),
        // The same source as the calendar.
        authenticatedFetch('calendar/instances', { session, params: { ...params, start_date: startDate, end_date: endDate } }),
      ]);
      if (!isCurrent()) return;
      setLessonTemplates(Array.isArray(templates) ? templates.filter((template) => template?.is_active !== false) : []);

      const now = new Date();
      const upcoming = (Array.isArray(instances) ? instances : [])
        .filter((item) => {
          const start = new Date(item?.datetime_start);
          return !Number.isNaN(start.getTime()) && start > now;
        })
        .sort((a, b) => new Date(a.datetime_start).getTime() - new Date(b.datetime_start).getTime());
      setNextLesson(upcoming[0] || null);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load overview data', err);
      setError(err);
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  }, [activeOrgId, latestLessons, session, studentId]);

  const loadBilling = useCallback(async () => {
    if (!studentId || !activeOrgId || !canViewBilling) return;
    const isCurrent = latestBilling.begin();
    setIsBillingLoading(true);
    setBillingError(null);
    try {
      const payload = await authenticatedFetch('billing', {
        session,
        params: { org_id: activeOrgId, view: 'wallet', student_id: studentId },
      });
      if (!isCurrent()) return;
      setBillingSnapshot(payload || null);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('Failed to load student financial summary', err);
      setBillingSnapshot(null);
      setBillingError(err);
    } finally {
      if (isCurrent()) setIsBillingLoading(false);
    }
  }, [activeOrgId, canViewBilling, latestBilling, session, studentId]);

  const hasTags = Array.isArray(student?.tags) && student.tags.length > 0;
  useEffect(() => { void loadLessons(); }, [loadLessons]);
  useEffect(() => { void loadBilling(); }, [loadBilling]);
  useEffect(() => { if (hasTags) void loadTags(); }, [hasTags, loadTags]);

  if (!student) {
    return (
      <div className="flex items-center justify-center py-8">
        <p className="text-neutral-500">אין פרטים להצגה.</p>
      </div>
    );
  }

  // A student holds tag ids; a tag shows when its name is known.
  const tagNames = hasTags
    ? tagOptions.filter((tag) => student.tags.includes(tag.id)).map((tag) => tag.name)
    : [];
  const internalNotes = student?.notes_internal || '';
  const PreferredContactIcon = preferredContact?.icon || MessageCircle;
  const financialSummary = billingSnapshot?.wallet || {};
  const balanceAgorot = coerceAgorot(financialSummary.balance);
  const balanceTone = balanceAgorot > 0
    ? {
      cardClassName: 'bg-emerald-50 border-emerald-100',
      valueClassName: 'text-emerald-700',
      labelClassName: 'text-emerald-600',
      badgeClassName: 'border-emerald-200 bg-emerald-100 text-emerald-800',
      badgeLabel: 'זיכוי',
    }
    : balanceAgorot < 0
      ? {
        cardClassName: 'bg-amber-50 border-amber-100',
        valueClassName: 'text-amber-700',
        labelClassName: 'text-amber-600',
        badgeClassName: 'border-amber-200 bg-amber-100 text-amber-800',
        badgeLabel: 'חוב',
      }
      : {
        cardClassName: 'bg-slate-50 border-slate-200',
        valueClassName: 'text-slate-700',
        labelClassName: 'text-slate-600',
        badgeClassName: 'border-slate-200 bg-slate-100 text-slate-700',
        badgeLabel: 'מאוזן',
      };

  // Compute age
  const age = ageOn(student?.date_of_birth, todayKey());

  const relativeTime = nextLesson ? formatRelativeTime(nextLesson.datetime_start) : null;

  return (
    <div className="grid grid-cols-1 gap-3 max-sm:[&_h3]:text-sm md:grid-cols-2 md:gap-5 xl:grid-cols-3">

      {/* ── CARD: Next Lesson (Hero) ── */}
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden md:col-span-2 xl:col-span-2">
        <div className="h-1.5 bg-green-500" />
        <div className="p-3 sm:p-6">
          <div className="mb-2 flex items-center gap-2 sm:mb-4">
            <div className="w-9 h-9 rounded-lg bg-green-100 text-green-600 hidden sm:flex items-center justify-center text-lg">📅</div>
            <h3 className="font-semibold text-zinc-800">השיעור הבא</h3>
            {relativeTime && (
              <span className="me-auto inline-flex items-center rounded-full bg-green-50 text-green-700 border border-green-200 px-2.5 py-0.5 text-xs font-medium">
                {relativeTime}
              </span>
            )}
          </div>

          {isLoading ? (
            <CardSpinner />
          ) : error ? (
            <LoadFailedNotice message="טעינת השיעורים נכשלה." error={error} onRetry={loadLessons} className="py-4" />
          ) : nextLesson ? (
            <div className="flex flex-col sm:flex-row sm:items-center gap-5">
              <div className="hidden w-16 h-16 rounded-2xl bg-gradient-to-br from-green-400 to-emerald-500 text-white sm:flex items-center justify-center text-3xl shadow-md shadow-green-200/50 shrink-0">
                📋
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold sm:text-xl">{getServiceName(nextLesson)}</p>
                <p className="text-sm text-muted-foreground mt-1">{formatDateTime(nextLesson.datetime_start)}</p>
                <p className="text-sm text-muted-foreground">
                  מדריך: {getInstructorFullName(nextLesson)}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground py-4">אין שיעורים ב-14 הימים הקרובים</p>
          )}
        </div>
      </div>

      {/* ── CARD: Guardian ── */}
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden">
        <div className="h-1.5 bg-violet-500" />
        <div className="space-y-3 p-3 sm:space-y-4 sm:p-5">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-lg bg-violet-100 text-violet-600 hidden sm:flex items-center justify-center text-lg">👨‍👩‍👦</div>
            <h3 className="font-semibold text-zinc-800">אפוטרופוס ראשי</h3>
          </div>

          {guardian ? (
            <>
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-violet-100 text-violet-700 flex items-center justify-center font-bold text-sm">
                  {getGuardianInitials(guardian)}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-medium">{getGuardianName(guardian)}</p>
                  <p className="text-xs text-muted-foreground">
                    {guardianRelationshipLabel(guardian.relationship)}
                  </p>
                </div>
              </div>
              <dl className="text-sm space-y-2">
                {guardian.phone && (
                  <div className="flex items-center justify-between">
                    <dt className="text-muted-foreground text-xs">טלפון</dt>
                    <dd className="font-medium" dir="ltr">{guardian.phone}</dd>
                  </div>
                )}
                {guardian.email && (
                  <div className="flex items-center justify-between">
                    <dt className="text-muted-foreground text-xs">אימייל</dt>
                    <dd className="font-medium text-xs" dir="ltr">{guardian.email}</dd>
                  </div>
                )}
              </dl>
              <div className="flex gap-2 pt-1">
                {(guardian.phone || preferredContact) && (
                  <>
                    {guardian.phone && (
                      <a
                        href={`tel:${guardian.phone}`}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-border bg-white px-3 py-2 text-xs font-medium hover:bg-accent transition max-sm:min-h-10"
                      >
                        <Phone className="h-3 w-3" /> שיחה
                      </a>
                    )}
                    {preferredContact && (
                      <a
                        href={preferredContact.href}
                        target={preferredContact.external ? '_blank' : undefined}
                        rel={preferredContact.external ? 'noopener noreferrer' : undefined}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-border bg-white px-3 py-2 text-xs font-medium hover:bg-accent transition max-sm:min-h-10"
                      >
                        <PreferredContactIcon className="h-3 w-3" /> {preferredContact.label}
                      </a>
                    )}
                  </>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">אין אפוטרופוס</p>
          )}
        </div>
      </div>

      {/* ── CARD: Weekly Schedule ── */}
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden md:col-span-2">
        <div className="h-1.5 bg-blue-500" />
        <div className="p-3 sm:p-5">
          <div className="flex items-center gap-2 mb-4">
            <div className="w-9 h-9 rounded-lg bg-blue-100 text-blue-600 hidden sm:flex items-center justify-center text-lg">🗓</div>
            <h3 className="font-semibold text-zinc-800">לוח שבועי קבוע</h3>
          </div>

          {isLoading ? (
            <CardSpinner />
          ) : error ? (
            <LoadFailedNotice message="טעינת הלוח הקבוע נכשלה." onRetry={loadLessons} className="py-4" />
          ) : lessonTemplates.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-muted-foreground">
                    <th className="pb-2.5 pe-2 font-medium text-xs">יום</th>
                    <th className="pb-2.5 font-medium text-xs">שעה</th>
                    <th className="pb-2.5 font-medium text-xs">שירות</th>
                    <th className="pb-2.5 font-medium text-xs">מדריך</th>
                  </tr>
                </thead>
                <tbody>
                  {lessonTemplates.map((template) => (
                    <tr key={template.id} className="border-b border-border/60 hover:bg-gray-50/50 transition">
                      <td className="py-3 pe-2 font-medium">{formatDayOfWeek(template.day_of_week)}</td>
                      <td className="py-3">{formatTemplateTime(template.time_of_day)}</td>
                      <td className="py-3">
                        {getServiceName(template)}
                        {template.service?.is_active === false ? <span className="block text-xs font-medium text-amber-700">השירות הושבת</span> : null}
                      </td>
                      <td className="py-3">{getInstructorFullName(template)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground py-2">אין שיעורים קבועים</p>
          )}
        </div>
      </div>

      {/* ── CARD: Financial Summary (admin, owner and office only) ── */}
      {canViewBilling ? (
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden">
        <div className="h-1.5 bg-amber-500" />
        <div className="space-y-3 p-3 sm:space-y-4 sm:p-5">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-lg bg-amber-100 text-amber-600 hidden sm:flex items-center justify-center text-lg">💰</div>
            <h3 className="font-semibold text-zinc-800">סיכום כספי</h3>
          </div>
          {billingError ? (
            <LoadFailedNotice message="טעינת היתרה נכשלה." error={billingError} onRetry={loadBilling} className="py-4" />
          ) : isBillingLoading || !billingSnapshot ? (
            <CardSpinner />
          ) : (
            <>
              <div className={`rounded-lg border p-3 ${balanceTone.cardClassName}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className={`text-xs ${balanceTone.labelClassName}`}>יתרה</p>
                  <Badge variant="outline" className={balanceTone.badgeClassName}>{balanceTone.badgeLabel}</Badge>
                </div>
                <p className={`mt-0.5 text-xl font-bold ${balanceTone.valueClassName}`}>{formatCurrency(balanceAgorot)}</p>
                {financialSummary.unmarked_count > 0 ? (
                  <p className="mt-1 text-xs text-amber-800">
                    {describeUnmarkedIncluded(financialSummary.unmarked_amount, financialSummary.unmarked_count)}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
      ) : null}

      {/* ── CARD: Internal Notes ── */}
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden md:col-span-2 xl:col-span-2">
        <div className="h-1.5 bg-yellow-400" />
        <div className="p-3 sm:p-5">
          <div className="mb-2 flex items-center gap-2 sm:mb-3">
            <div className="w-9 h-9 rounded-lg bg-yellow-100 text-yellow-600 hidden sm:flex items-center justify-center text-lg">📝</div>
            <h3 className="font-semibold text-zinc-800">הערות פנימיות</h3>
          </div>
          {internalNotes ? (
            <div className="rounded-lg bg-yellow-50 border border-yellow-100 p-4">
              <p className="text-sm text-zinc-700 leading-relaxed whitespace-pre-wrap">{internalNotes}</p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">אין הערות פנימיות</p>
          )}
        </div>
      </div>

      {/* ── CARD: Personal Details ── */}
      <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden">
        <div className="h-1.5 bg-gray-400" />
        <div className="space-y-3 p-3 sm:space-y-4 sm:p-5">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-lg bg-gray-100 text-gray-500 hidden sm:flex items-center justify-center text-lg">👤</div>
            <h3 className="font-semibold text-zinc-800">פרטים אישיים</h3>
          </div>
          {student?.safety_note ? (
            <p className="flex items-start gap-1.5 text-sm font-semibold text-red-800" data-safety-note>
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 whitespace-pre-line break-words"><span className="sr-only">חשוב לדעת בשיעור: </span>{student.safety_note}</span>
            </p>
          ) : null}
          <dl className="text-sm space-y-3">
            <DetailRow label="שם מלא" value={[student.first_name, student.middle_name, student.last_name].filter(Boolean).join(' ')} />
            {student.identity_number && <DetailRow label="תעודת זהות" value={student.identity_number} />}
            <DetailRow
              label="תאריך לידה"
              value={student.date_of_birth
                ? `${formatDateKey(student.date_of_birth)}${age != null ? ` (גיל ${age})` : ''}`
                : <span className="text-amber-700">חסר</span>}
            />
            {student.phone && <DetailRow label="טלפון" value={student.phone} dir="ltr" />}
            {student.email && <DetailRow label="אימייל" value={student.email} dir="ltr" small />}
            {NOTIFICATION_METHOD_HE[student.default_notification_method] && (
              <DetailRow label="שיטת התראה" value={NOTIFICATION_METHOD_HE[student.default_notification_method]} />
            )}
          </dl>
        </div>
      </div>

      {/* ── CARD: Tags ── */}
      {tagNames.length > 0 && (
        <div className="bg-white rounded-xl border border-border shadow-sm overflow-hidden xl:col-span-3 md:col-span-2">
          <div className="h-1.5 bg-teal-500" />
          <div className="p-3 sm:p-5">
            <div className="mb-2 flex items-center gap-2 sm:mb-3">
              <div className="w-9 h-9 rounded-lg bg-teal-100 text-teal-600 hidden sm:flex items-center justify-center text-lg">🏷</div>
              <h3 className="font-semibold text-zinc-800">תגיות</h3>
            </div>
            <div className="flex flex-wrap gap-2">
              {tagNames.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center rounded-full bg-teal-50 text-teal-700 border border-teal-200 px-3 py-1.5 text-xs font-medium"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DetailRow({ label, value, dir, small }) {
  return (
    <>
      <div className="flex items-center justify-between">
        <dt className="text-muted-foreground text-xs">{label}</dt>
        <dd className={`font-medium ${small ? 'text-xs' : ''}`} dir={dir}>
          {value || '—'}
        </dd>
      </div>
      <hr className="border-border/50" />
    </>
  );
}
