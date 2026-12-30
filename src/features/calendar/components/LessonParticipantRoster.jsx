import { useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Check,
  ExternalLink,
  FileCheck,
  FileEdit,
  Loader2,
  Mail,
  MessageCircle,
  MoreHorizontal,
  Phone,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
  UserMinus,
  XCircle,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { Label } from '../../../components/ui/label';
import { Textarea } from '../../../components/ui/textarea';
import { Popover, PopoverContent, PopoverTrigger } from '../../../components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';
import { localDateKey, localTime, todayKey } from '@/lib/local-time.js';
import { getParticipantDisplayName } from '../utils/participantDisplay.js';
import {
  ATTENDANCE_MARK_UNCHANGED_REASON,
  absenceNeedsPayChoice,
  absenceCompensationChoice,
  INSTRUCTOR_PRESENCE_ANSWERS,
  INSTRUCTOR_PRESENCE_QUESTION,
  INSTRUCTOR_PRESENCE_REQUIRED,
  withAbsenceWaiver,
  getParticipantCardHref,
  getParticipantStatusDisplay,
  hasAttendanceMarkChanged,
  describeMarkAmounts,
  describeStatusCharge,
  describeStatusPay,
  shouldShowGraceWaiver,
} from '../utils/lessonDialogModel.js';
import { DetailHint } from './DetailHint.jsx';
import { LessonImpactStrip, ParticipantStatusPill } from './LessonImpactStrip.jsx';

const ABSENCE_STATUSES = ['no_show', 'cancelled_student', 'cancelled_clinic'];

const AVATAR_CLASSES = {
  attended: 'bg-emerald-50 text-emerald-700',
  no_show: 'bg-red-50 text-red-700',
  cancelled_student: 'bg-slate-100 text-slate-500',
  cancelled_clinic: 'bg-slate-100 text-slate-500',
};

function getInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2);
  return parts[0][0] + parts[parts.length - 1][0];
}

function formatShortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(date);
}

function HintIcon({ label, children }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-xs whitespace-pre-line text-start text-xs leading-relaxed">{label}</TooltipContent>
    </Tooltip>
  );
}

// A finger needs about 44px and a gap, so a tap on one mark does not hit the next one.
const ICON_SIZE = 'h-11 w-11 sm:h-8 sm:w-8';

function IconButton({ label, className = '', ...props }) {
  return (
    <HintIcon label={label}>
      <Button type="button" size="sm" variant="ghost" aria-label={label} className={`${ICON_SIZE} p-0 ${className}`} {...props} />
    </HintIcon>
  );
}

function HmoBadge({ coverage }) {
  if (!coverage?.hmo_provider_name) return null;
  const lines = [
    [coverage.hmo_provider_name, coverage.hmo_provider_track_name].filter(Boolean).join(' · '),
    coverage.authorization_reference ? `מספר אישור: ${coverage.authorization_reference}` : null,
    coverage.available_lessons_to_book != null
      ? (coverage.authorized_lessons
        ? `פנויים לקביעה: ${coverage.available_lessons_to_book} מתוך ${coverage.authorized_lessons} מפגשים`
        : `פנויים לקביעה: ${coverage.available_lessons_to_book} מפגשים`)
      : null,
    coverage.expires_at ? `בתוקף עד ${formatShortDate(coverage.expires_at)}` : null,
    coverage.status === 'blocked' ? 'הכיסוי חסום, נדרשת בדיקה' : null,
  ].filter(Boolean);
  const tone = coverage.status === 'blocked'
    ? 'bg-amber-50 text-amber-800'
    : 'bg-violet-50 text-violet-700';

  return (
    <DetailHint label={lines.join('\n')} className={`inline-flex min-h-7 items-center rounded-md px-1.5 text-xs font-bold sm:min-h-5 ${tone}`}>
      {coverage.hmo_provider_name}
    </DetailHint>
  );
}

function ContactText({ contact }) {
  if (!contact?.phone && !contact?.email) {
    return <span>אין פרטי קשר</span>;
  }
  return (
    <span>
      {contact.source === 'guardian' ? `${contact.name || 'הורה/אפוטרופוס'} (הורה) · ` : ''}
      <bdi dir="ltr">{contact.phone || contact.email}</bdi>
    </span>
  );
}

function ReminderBell({ participant, contact, waPhone, hasSent, hasConfirmed, disabled, onSendWhatsApp, onSendEmail, onConfirmArrival, onDeclineArrival }) {
  const [open, setOpen] = useState(false);
  const name = getParticipantDisplayName(participant, 'לקוח/ה');
  const stateLabel = hasConfirmed ? 'אישר/ה הגעה' : hasSent ? 'תזכורת נשלחה — ממתין לאישור הגעה' : 'לא נשלחה תזכורת';
  const colorClass = hasConfirmed ? 'text-emerald-600' : hasSent ? 'text-amber-600' : 'text-slate-500';
  const run = (action) => {
    setOpen(false);
    action();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" variant="ghost" className={`${ICON_SIZE} p-0 ${colorClass}`} aria-label={`תזכורת: ${stateLabel}`} disabled={disabled}>
              <Bell className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent className="text-xs">{stateLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-72 space-y-2.5 p-3 text-start" dir="rtl">
        <div className="text-sm font-bold text-slate-900">תזכורת · {name}</div>
        <div className="text-xs text-slate-500"><ContactText contact={contact} /></div>
        {hasConfirmed ? (
          <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
            <Check className="h-3.5 w-3.5" /> אישר/ה הגעה
          </div>
        ) : hasSent ? (
          <>
            <div className="text-xs text-slate-600">התזכורת נשלחה. מה ענו?</div>
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => run(() => onConfirmArrival(participant))}>
                <ThumbsUp className="h-3.5 w-3.5" /> אישר/ה הגעה
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => run(() => onDeclineArrival(participant))}>
                <ThumbsDown className="h-3.5 w-3.5" /> לא יגיע/תגיע
              </Button>
            </div>
            {waPhone ? (
              <Button type="button" size="sm" variant="ghost" className="h-8 gap-1.5 text-xs" onClick={() => run(() => onSendWhatsApp(participant))}>
                <MessageCircle className="h-3.5 w-3.5" /> שליחה חוזרת בוואטסאפ
              </Button>
            ) : null}
          </>
        ) : waPhone || contact?.email ? (
          <>
            <div className="flex flex-wrap gap-1.5">
              {waPhone ? (
                <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => run(() => onSendWhatsApp(participant))}>
                  <MessageCircle className="h-3.5 w-3.5" /> וואטסאפ
                </Button>
              ) : null}
              {contact?.email ? (
                <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => run(() => onSendEmail(participant))}>
                  <Mail className="h-3.5 w-3.5" /> מייל
                </Button>
              ) : null}
            </div>
            <div className="text-xs text-slate-500">ההודעה תיפתח מוכנה לשליחה, והתזכורת תסומן כנשלחה.</div>
          </>
        ) : (
          <div className="text-xs text-slate-500">אי אפשר לשלוח תזכורת — עדכנו פרטי קשר בכרטיס הלקוח.</div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function ReportSignal({ participant, report, loading, loadFailed, onOpen, onOpenSaved, onRetry }) {
  if (report) {
    return (
      <IconButton label="צפייה בדיווח המפגש" className="text-emerald-600 hover:text-emerald-700" onClick={() => onOpenSaved(participant, report)} data-open-report={participant.id}>
        <FileCheck className="h-4 w-4" />
      </IconButton>
    );
  }
  if (loading) {
    return (
      <span role="status" className={`grid ${ICON_SIZE} place-items-center text-slate-500`} aria-label="בודקים את סטטוס הדיווח">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      </span>
    );
  }
  if (loadFailed) {
    return <IconButton label="בדיקת סטטוס הדיווח נכשלה, לחיצה לניסיון חוזר" className="text-red-500" onClick={onRetry}><RotateCcw className="h-4 w-4" /></IconButton>;
  }
  return <IconButton label="תיעוד דיווח מפגש" className="text-amber-600 hover:text-amber-700" onClick={() => onOpen(participant)}><FileEdit className="h-4 w-4" /></IconButton>;
}

const PAY_CHOICES = [
  { value: 'compensated', label: 'לשלם' },
  { value: 'not_compensated', label: 'לא לשלם' },
];

function AbsenceForm({
  canManageAll,
  lessonStarted,
  participant,
  absenceForm,
  setAbsenceForm,
  error,
  requirements,
  requirementsLoading,
  amounts,
  billingPolicy,
  earningsPolicy,
  instructorName,
  busy,
  onStatusChange,
  onClose,
  onContinue,
  onAccept,
}) {
  const waiverEligible = canManageAll && shouldShowGraceWaiver(billingPolicy, absenceForm.status);
  const waived = waiverEligible && absenceForm.waiveFee === true;
  const needsCompensation = canManageAll && ABSENCE_STATUSES.includes(absenceForm.status)
    && absenceNeedsPayChoice(requirements, waived);
  const asksPresence = waived && lessonStarted;
  const unchanged = !hasAttendanceMarkChanged(participant, {
    status: absenceForm.status,
    notes: absenceForm.notes,
    instructorCompensationDecision: absenceCompensationChoice(absenceForm),
    isExcused: waived,
  });
  // The office approves an instructor's absence as it is, or changes something and goes on as usual.
  const approving = absenceForm.reviewing === true && unchanged;
  let amountsText = `${waived ? 'ללא חיוב' : describeStatusCharge(billingPolicy, absenceForm.status)} · ${describeStatusPay(earningsPolicy, absenceForm.status)}`;
  if (amounts?.projected) amountsText = describeMarkAmounts(amounts.projected);
  else if (amounts?.loading) amountsText = 'בודקים את הסכומים...';
  const unchangedHintId = `absence-unchanged-${participant.id}`;
  const chip = (selected) => `inline-flex flex-col items-start rounded-lg border px-3 py-1.5 text-start text-xs font-bold transition ${
    selected ? 'border-primary bg-primary/10 text-slate-900' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
  }`;

  return (
    <div className="grid gap-3 border-t border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 sm:grid-cols-2" role="group" aria-label={`סימון היעדרות עבור ${getParticipantDisplayName(participant, 'לקוח/ה')}`}>
      {canManageAll ? <div className="sm:col-span-2">
        <div className="mb-1.5 text-xs font-bold text-slate-600">מה קרה?</div>
        <div className="flex flex-wrap gap-1.5" role="radiogroup">
          {ABSENCE_STATUSES.filter((status) => lessonStarted || status !== 'no_show').map((status) => (
            <button
              key={status}
              type="button"
              role="radio"
              aria-checked={absenceForm.status === status}
              className={chip(absenceForm.status === status)}
              onClick={() => onStatusChange(status)}
            >
              {getParticipantStatusDisplay(status).label}
              <span className={`text-[11px] font-semibold ${absenceForm.status === status ? 'text-primary' : 'text-slate-400'}`}>
                {waived && absenceForm.status === status ? 'ללא חיוב' : describeStatusCharge(billingPolicy, status)}
              </span>
            </button>
          ))}
        </div>
      </div> : null}

      {requirementsLoading ? (
        <div className="flex items-center gap-2 text-xs text-slate-500 sm:col-span-2">
          <Loader2 className="h-3 w-3 animate-spin" /> בודקים את דרישות הסטטוס...
        </div>
      ) : null}

      {needsCompensation ? (
        <div>
          <div className="mb-1.5 flex items-center gap-2 text-xs font-bold text-slate-600">
            <span id={`absence-pay-${participant.id}`}>
              {asksPresence ? INSTRUCTOR_PRESENCE_QUESTION : `שכר ל${instructorName || 'מדריך/ה'} על המפגש`}
            </span>
            {absenceForm.compensationFromPolicy ? (
              <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-[11px] font-bold text-primary">לפי הגדרות השכר</span>
            ) : null}
          </div>
          <div className="flex gap-1.5" role="radiogroup" aria-labelledby={`absence-pay-${participant.id}`}>
            {(asksPresence ? INSTRUCTOR_PRESENCE_ANSWERS : PAY_CHOICES).map(({ value, label, hint }) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={absenceForm.instructorCompensationDecision === value}
                className={chip(absenceForm.instructorCompensationDecision === value)}
                onClick={() => setAbsenceForm((prev) => ({ ...prev, instructorCompensationDecision: value, compensationFromPolicy: false }))}
              >
                {label}
                {hint ? <span className="text-[11px] font-semibold text-slate-500">{hint}</span> : null}
              </button>
            ))}
          </div>
          {waived && !lessonStarted ? (
            <p className="mt-1 text-xs text-slate-500">השיעור עוד לא התחיל. אם המדריך/ה כבר התכונן/ה, אפשר לשלם.</p>
          ) : null}
        </div>
      ) : null}

      {waiverEligible ? (
        <div>
          <div className="mb-1.5 text-xs font-bold text-slate-600">חיוב הלקוח/ה</div>
          <div className="flex items-center gap-2">
            <Checkbox
              id={`waive-fee-${participant.id}`}
              checked={absenceForm.waiveFee === true}
              onCheckedChange={(checked) => setAbsenceForm((prev) => withAbsenceWaiver(prev, checked === true, { lessonStarted }))}
            />
            <Label htmlFor={`waive-fee-${participant.id}`} className="text-xs font-semibold">ויתור על החיוב</Label>
          </div>
        </div>
      ) : null}

      <div className="sm:col-span-2">
        <Label htmlFor={`absence-note-${participant.id}`} className="text-xs font-bold text-slate-600">הערה (לא חובה)</Label>
        <Textarea
          id={`absence-note-${participant.id}`}
          className="mt-1 resize-none bg-white text-sm"
          rows={2}
          placeholder="לדוגמה: הודיעה בבוקר שהיא חולה"
          value={absenceForm.notes}
          onChange={(event) => setAbsenceForm((prev) => ({ ...prev, notes: event.target.value }))}
        />
      </div>

      {approving ? (
        <p className="text-xs text-slate-700 sm:col-span-2" data-absence-meaning>
          אישור בלי שינוי: {amountsText}. אחרי האישור רק המשרד יכול לשנות את הסימון.
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-1.5 sm:col-span-2">
        {error ? (
          <span className="me-auto inline-flex items-center gap-1.5 text-xs font-medium text-red-700">
            <AlertTriangle className="h-3.5 w-3.5" /> {error}
          </span>
        ) : null}
        {!error && needsCompensation && !absenceForm.instructorCompensationDecision ? (
          <span className="me-auto text-xs font-medium text-amber-800">{asksPresence ? INSTRUCTOR_PRESENCE_REQUIRED : 'יש לבחור אם לשלם על המפגש.'}</span>
        ) : null}
        <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={onClose} disabled={busy}>ביטול</Button>
        {/* The title sits on a wrapper: a disabled button takes no pointer events, so it shows no tooltip. */}
        <span title={unchanged && !approving ? ATTENDANCE_MARK_UNCHANGED_REASON : undefined}>
          <Button
            type="button"
            size="sm"
            className="h-8 bg-primary text-xs text-primary-foreground hover:bg-primary/90"
            onClick={() => (approving ? onAccept(participant) : onContinue())}
            disabled={(unchanged && !approving) || busy || requirementsLoading || (canManageAll && !requirements) || (needsCompensation && !absenceForm.instructorCompensationDecision)}
            aria-describedby={unchanged && !approving ? unchangedHintId : undefined}
          >
            {approving ? 'אישור ההיעדרות' : 'המשך'}
          </Button>
        </span>
        {unchanged && !approving ? <span id={unchangedHintId} className="sr-only">{ATTENDANCE_MARK_UNCHANGED_REASON}</span> : null}
      </div>
    </div>
  );
}

function absenceMenuLabel(status, canManageAll) {
  if (!canManageAll) return status === 'attended' ? 'סימון היעדרות' : 'עריכת ההערה';
  return status === 'attended' ? 'סימון היעדרות / ביטול' : 'שינוי סיבת ההיעדרות';
}

function ParticipantRow(props) {
  const {
    participant,
    localReminderState,
    lessonStarted,
    startTime,
    canManageAll,
    isMarkingAttendance,
    reminderUpdating,
    sessionReportsEnabled,
    reportsByParticipant,
    sessionReportsLoading,
    sessionReportsLoadFailed,
    onOpenSessionReport,
    onOpenSavedReport,
    onRetrySessionReports,
    resolveReminderContact,
    formatPhoneForWhatsApp,
    onMarkAttended,
    onOpenAbsence,
    onRestore,
    onSendWhatsApp,
    onSendEmail,
    onConfirmArrival,
    onDeclineArrival,
    absenceForm,
    statusStrip,
  } = props;

  const status = participant.participant_status || 'scheduled';
  const isScheduled = status === 'scheduled';
  const name = getParticipantDisplayName(participant, 'לא ידוע');
  const safetyNote = participant.client_profile?.safety_note || '';
  const markNote = typeof participant.metadata?.notes === 'string' ? participant.metadata.notes.trim() : '';
  const awaitsOffice = canManageAll && participant.absence_awaits_office === true;
  const reminder = localReminderState[participant.id] || {};
  const hasSent = reminder.reminder_sent ?? participant.reminder_sent ?? false;
  const hasConfirmed = reminder.reminder_seen ?? participant.reminder_seen ?? false;
  const contact = resolveReminderContact(participant);
  const waPhone = formatPhoneForWhatsApp(contact.phone);
  const isAbsenceOpen = absenceForm?.participantId === participant.id;
  const isStripOpen = statusStrip?.participantId === participant.id;
  const busy = isAbsenceOpen || isStripOpen || isMarkingAttendance;
  const cardHref = getParticipantCardHref(participant);

  // A cancellation, any change of one, and a mark that the office already handled are the office's.
  const canChangeMark = !isScheduled && (canManageAll || (!status.startsWith('cancelled') && !participant.mark_closed_by_office));
  // Before the lesson only the office has something to mark: a cancellation.
  const canOpenAbsence = lessonStarted || canManageAll;
  const marksFrom = isScheduled && !lessonStarted && localDateKey(startTime) === todayKey() ? localTime(startTime) : '';
  // Someone added by mistake is taken out; a lesson is never left with nobody in it.
  const canRemove = canManageAll && isScheduled && props.participantCount > 1;
  const showBell = canManageAll && isScheduled;
  const showReport = sessionReportsEnabled && lessonStarted && ['attended', 'scheduled'].includes(status);
  const hasSignals = showBell || showReport;

  return (
    <>
      <div className="grid grid-cols-[40px_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 px-3.5 py-3 sm:grid-cols-[40px_minmax(0,1fr)_auto]" data-participant-row={participant.id}>
        <div className={`grid h-10 w-10 select-none place-items-center rounded-xl text-[13px] font-bold ${AVATAR_CLASSES[status] || 'bg-primary/10 text-primary'}`} aria-hidden="true">
          {getInitials(name)}
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2 text-[15px] font-bold text-slate-900">
            {name}
            <HmoBadge coverage={participant.hmo_coverage} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
            {!isScheduled ? <ParticipantStatusPill status={status} /> : null}
            {isScheduled && lessonStarted ? <ParticipantStatusPill label="טרם סומן" tone="open" /> : null}
            {(!isScheduled || lessonStarted) ? <span aria-hidden="true" className="text-slate-300">·</span> : null}
            <ContactText contact={contact} />
            {marksFrom ? <span>· סימון נוכחות מ־{marksFrom}</span> : null}
          </div>
          {awaitsOffice || (status === 'no_show' && markNote) ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700" data-absence-review={awaitsOffice ? participant.id : undefined}>
              {markNote ? <span className="min-w-0 whitespace-pre-line break-words">"{markNote}"</span> : null}
              {awaitsOffice ? (
                <>
                  <span className="font-semibold text-amber-800">סומן על ידי המדריך/ה, לטיפול המשרד</span>
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onOpenAbsence(participant.id, { status, reviewing: true })} disabled={busy}>בדיקה ואישור</Button>
                </>
              ) : null}
            </div>
          ) : null}
          {safetyNote ? (
            <div className="flex items-start gap-1.5 text-sm font-semibold text-red-800" data-safety-note>
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 whitespace-pre-line break-words"><span className="sr-only">חשוב לדעת: </span>{safetyNote}</span>
            </div>
          ) : null}
        </div>

        <div className="col-span-2 flex items-center justify-end gap-2 sm:col-span-1 sm:gap-0.5">
          {showBell ? (
            <ReminderBell
              participant={participant}
              contact={contact}
              waPhone={waPhone}
              hasSent={hasSent}
              hasConfirmed={hasConfirmed}
              disabled={reminderUpdating}
              onSendWhatsApp={onSendWhatsApp}
              onSendEmail={onSendEmail}
              onConfirmArrival={onConfirmArrival}
              onDeclineArrival={onDeclineArrival}
            />
          ) : null}
          {showReport ? (
            <ReportSignal
              participant={participant}
              report={reportsByParticipant?.[participant.id] || null}
              loading={sessionReportsLoading}
              loadFailed={sessionReportsLoadFailed}
              onOpen={onOpenSessionReport}
              onOpenSaved={onOpenSavedReport}
              onRetry={onRetrySessionReports}
            />
          ) : null}
          {hasSignals ? <span className="mx-1.5 h-5 w-px bg-slate-200" aria-hidden="true" /> : null}

          {isScheduled ? (
            <>
              {lessonStarted ? (
                <IconButton label="סימון נוכחות" className="text-emerald-600 hover:bg-emerald-50 hover:text-emerald-700" onClick={() => onMarkAttended(participant)} disabled={busy} data-mark-attended={participant.id}>
                  <Check className="h-4 w-4" />
                </IconButton>
              ) : null}
              {canOpenAbsence ? (
                <IconButton label={!lessonStarted ? 'ביטול' : canManageAll ? 'היעדרות או ביטול' : 'סימון היעדרות'} className="text-red-500 hover:bg-red-50 hover:text-red-600" onClick={() => onOpenAbsence(participant.id)} disabled={busy}>
                  <XCircle className="h-4 w-4" />
                </IconButton>
              ) : null}
            </>
          ) : null}
          {/* No tooltip here: focus returns to this trigger when the menu closes, and an open tooltip
              would swallow the next Escape instead of letting it close the dialog. */}
          <DropdownMenu dir="rtl">
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="ghost" className={`${ICON_SIZE} p-0 text-slate-500`} aria-label="פעולות נוספות" disabled={busy}>
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
              {canChangeMark && lessonStarted && status !== 'attended' ? (
                <DropdownMenuItem onSelect={() => onMarkAttended(participant)} className="gap-2"><Check className="h-3.5 w-3.5" /> סימון נוכחות</DropdownMenuItem>
              ) : null}
              {canChangeMark ? (
                <>
                  <DropdownMenuItem onSelect={() => onOpenAbsence(participant.id, ABSENCE_STATUSES.includes(status) ? { status } : {})} className="gap-2">
                    <XCircle className="h-3.5 w-3.5" /> {absenceMenuLabel(status, canManageAll)}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onRestore(participant)} className="gap-2"><RotateCcw className="h-3.5 w-3.5" /> החזרה למתוכנן</DropdownMenuItem>
                </>
              ) : null}
              {canRemove ? (
                <DropdownMenuItem onSelect={() => props.onRemove(participant)} className="gap-2" data-remove-participant={participant.id}>
                  <UserMinus className="h-3.5 w-3.5" /> הסרה מהשיעור
                </DropdownMenuItem>
              ) : null}
              {contact.phone ? (
                <DropdownMenuItem asChild className="gap-2">
                  <a href={`tel:${contact.phone}`}><Phone className="h-3.5 w-3.5" /> התקשרות · <bdi dir="ltr">{contact.phone}</bdi></a>
                </DropdownMenuItem>
              ) : null}
              {cardHref ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild className="gap-2">
                    <a href={cardHref} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3.5 w-3.5" /> פתיחת כרטיס לקוח</a>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {isAbsenceOpen ? (
        <AbsenceForm
          canManageAll={canManageAll}
          lessonStarted={lessonStarted}
          participant={participant}
          absenceForm={absenceForm}
          setAbsenceForm={props.setAbsenceForm}
          error={props.absenceFormError}
          requirements={props.absenceRequirements}
          requirementsLoading={props.absenceRequirementsLoading}
          amounts={props.absenceAmounts}
          billingPolicy={props.billingPolicy}
          earningsPolicy={props.earningsPolicy}
          instructorName={props.instructorName}
          busy={isMarkingAttendance}
          onStatusChange={props.onAbsenceStatusChange}
          onClose={props.onCloseAbsence}
          onContinue={props.onContinueAbsence}
          onAccept={props.onAcceptAbsence}
        />
      ) : null}

      {isStripOpen ? (
        <LessonImpactStrip
          fromStatus={status}
          toStatus={statusStrip.targetStatus}
          loading={statusStrip.loading}
          preview={statusStrip.preview}
          error={statusStrip.error}
          note={statusStrip.note}
          unchanged={statusStrip.unchanged === true}
          hideImpact={statusStrip.hideImpact === true}
          saving={isMarkingAttendance}
          onConfirm={props.onConfirmStrip}
          onCancel={props.onCancelStrip}
        />
      ) : null}
    </>
  );
}

/**
 * Participant list for the lesson dialog: one aligned row per participant (identity, status, small
 * contact line; reminder/report signals and actions grouped at the row end). The absence form and
 * the one-line confirm strip expand under the row they belong to.
 */
export function LessonParticipantRoster({ participants, ...rowProps }) {
  if (!participants.length) return null;
  return (
    <div className="divide-y divide-slate-100 overflow-visible rounded-2xl border border-slate-200 bg-white">
      {participants.map((participant) => (
        <ParticipantRow key={participant.id} participant={participant} participantCount={participants.length} {...rowProps} />
      ))}
    </div>
  );
}
