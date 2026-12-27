import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loader2, ShieldCheck, FileCheck2, Info, UserRound, PhoneCall, CalendarClock, WalletCards, ClipboardList, CheckCircle2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import SectionedFormRenderer from '@/features/forms/components/SectionedFormRenderer.jsx';
import { clearAnswersDraft, readAnswersDraft, saveAnswersDraft } from '@/features/forms/lib/answers-draft.js';
import { focusFirstInvalidField } from '@/features/forms/lib/focus-invalid.js';
import { buildInitialAnswers, getVisibleSections, normalizeFormSchema, normalizeVisibilityRules, validateVisibleAnswers } from '@/features/forms/lib/form-schema.js';
import { normalizePreferredTimeRangeToGrid, ceilClockTimeToGrid } from '@/lib/time-grid.js';

const DAYS_OF_WEEK = [
  { value: 0, label: 'ראשון', short: 'א' },
  { value: 1, label: 'שני', short: 'ב' },
  { value: 2, label: 'שלישי', short: 'ג' },
  { value: 3, label: 'רביעי', short: 'ד' },
  { value: 4, label: 'חמישי', short: 'ה' },
  { value: 5, label: 'שישי', short: 'ו' },
  { value: 6, label: 'שבת', short: 'ש' },
];

const CONTACT_RELATIONSHIP_OPTIONS = [
  { value: '', label: 'בחרו קרבה לתלמיד/ה' },
  { value: 'self', label: 'התלמיד/ה עצמו/ה' },
  { value: 'mother', label: 'אם' },
  { value: 'father', label: 'אב' },
  { value: 'caretaker', label: 'מטפל/ת' },
  { value: 'other', label: 'אחר' },
];

const PAYMENT_PATH_OPTIONS = [
  { value: 'unsure', label: 'לא בטוח/ה, צריך עזרה' },
  { value: 'private', label: 'תשלום פרטי' },
  { value: 'hmo', label: 'דרך גורם מממן' },
];

const HMO_APPROVAL_OPTIONS = [
  { value: '', label: 'בחרו סטטוס אישור' },
  { value: 'no_approval_yet', label: 'אין אישור עדיין' },
  { value: 'send_separately', label: 'האישור יישלח בנפרד בוואטסאפ/אימייל' },
];

function serializePreferredTimes(preferredTimesByDay) {
  if (!preferredTimesByDay || typeof preferredTimesByDay !== 'object') return [];
  return Object.entries(preferredTimesByDay)
    .map(([dayKey, ranges]) => {
      const day = Number(dayKey);
      if (!Number.isInteger(day) || day < 0 || day > 6) return null;
      const normalizedRanges = Array.isArray(ranges)
        ? ranges
            .map((range) => normalizePreferredTimeRangeToGrid(range))
            .filter(Boolean)
        : [];
      return normalizedRanges.length ? { day, ranges: normalizedRanges } : null;
    })
    .filter(Boolean);
}

function selectedDaysCoveredByRanges(preferredDays, preferredTimesByDay) {
  if (!Array.isArray(preferredDays) || preferredDays.length === 0) return false;
  const serializedRanges = serializePreferredTimes(preferredTimesByDay);
  if (serializedRanges.length === 0) return false;
  const coveredDays = new Set(serializedRanges.map((entry) => entry.day));
  return preferredDays.every((day) => coveredDays.has(day));
}

function buildWaitingListEvaluationAnswers(intakeValues, customAnswers) {
  return {
    ...customAnswers,
    wl_student_first_name: intakeValues?.studentFirstName || '',
    wl_student_last_name: intakeValues?.studentLastName || '',
    wl_identity_number: intakeValues?.identityNumber || '',
    wl_contact_relationship: intakeValues?.contactRelationship || '',
    wl_contact_name: intakeValues?.contactRelationship === 'self' ? '' : (intakeValues?.contactName || ''),
    wl_contact_last_name: intakeValues?.contactRelationship === 'self' ? '' : (intakeValues?.contactLastName || ''),
    wl_phone: intakeValues?.phone || '',
    wl_email: intakeValues?.email || '',
    wl_additional_service_ids: Array.isArray(intakeValues?.additionalServiceIds) ? intakeValues.additionalServiceIds : [],
    wl_preferred_days: Array.isArray(intakeValues?.preferredDays) ? intakeValues.preferredDays : [],
    wl_payment_path_intent: intakeValues?.paymentPathIntent || '',
    wl_hmo_provider_name: intakeValues?.paymentPathIntent === 'hmo' ? (intakeValues?.hmoProviderName || '') : '',
    wl_hmo_approval_status: intakeValues?.paymentPathIntent === 'hmo' ? (intakeValues?.hmoApprovalStatus || '') : '',
    wl_notes: intakeValues?.notes || '',
  };
}

function validateInviteIntake(values) {
  const errors = {};
  if (!String(values.studentFirstName || '').trim()) errors.studentFirstName = 'יש למלא שם פרטי.';
  if (!String(values.studentLastName || '').trim()) errors.studentLastName = 'יש למלא שם משפחה.';
  if (!String(values.identityNumber || '').trim()) errors.identityNumber = 'יש למלא מספר זהות.';
  if (!String(values.contactRelationship || '').trim()) errors.contactRelationship = 'יש לבחור מי איש הקשר.';
  if (values.contactRelationship && values.contactRelationship !== 'self' && !String(values.contactName || '').trim()) {
    errors.contactName = 'יש למלא את שם איש הקשר / האפוטרופוס.';
  }
  if (!Array.isArray(values.preferredDays) || values.preferredDays.length === 0) {
    errors.preferredDays = 'יש לבחור לפחות יום זמינות אחד.';
  }
  if (!selectedDaysCoveredByRanges(values.preferredDays, values.preferredTimesByDay)) {
    errors.preferredTimes = 'יש למלא לפחות טווח שעות אחד לכל יום שנבחר, או להסיר את היום.';
  }
  if (values.paymentPathIntent === 'hmo' && !String(values.hmoProviderName || '').trim()) {
    errors.hmoProviderName = 'יש למלא את שם הגורם המממן.';
  }
  if (values.paymentPathIntent === 'hmo' && !String(values.hmoApprovalStatus || '').trim()) {
    errors.hmoApprovalStatus = 'יש לבחור את סטטוס האישור.';
  }
  return errors;
}

function mapInviteLoadErrorMessage(code) {
  switch (String(code || '').trim()) {
    case 'invalid_invite_token':
    case 'invite_not_found':
      return 'הקישור הזה אינו תקין או שכבר אינו זמין. נא לבקש קישור חדש.';
    case 'invite_already_completed':
      return 'הטופס כבר נשלח דרך הקישור הזה. אם צריך לעדכן פרטים, נא לבקש קישור חדש.';
    case 'form_not_found':
      return 'לא הצלחנו לטעון את הטופס כרגע. אפשר לנסות שוב בעוד כמה דקות.';
    case 'form_not_published':
    case 'form_unavailable':
      return 'הטופס הזה אינו זמין כרגע למילוי. נא לבקש קישור חדש.';
    case 'failed_to_load_invite':
      return 'לא הצלחנו לטעון את הקישור כרגע. אפשר לנסות שוב בעוד כמה דקות.';
    default:
      return 'לא הצלחנו לפתוח את הקישור כרגע. אפשר לנסות שוב או לבקש קישור חדש מהארגון.';
  }
}

function mapInviteSubmitErrorMessage(code) {
  switch (String(code || '').trim()) {
    case 'invalid_invite_token':
    case 'invite_not_found':
      return 'הקישור הזה אינו תקין או שכבר פג תוקפו. נא לבקש קישור חדש.';
    case 'invite_already_completed':
      return 'הטופס כבר נשלח דרך הקישור הזה.';
    case 'missing_student_first_name':
    case 'missing_student_last_name':
    case 'missing_identity_number':
    case 'missing_contact_relationship':
    case 'missing_contact_name':
    case 'missing_preferred_days':
    case 'missing_preferred_times':
    case 'missing_hmo_provider_name':
    case 'missing_hmo_approval_status':
      return 'יש להשלים את כל שדות החובה לפני שליחת הטופס.';
    case 'failed_to_submit_intake':
    case 'failed_to_update_student':
    case 'failed_to_link_guardian':
    case 'failed_to_create_waiting_list':
      return 'לא הצלחנו לשמור את הפרטים כרגע. אפשר לנסות שוב בעוד כמה דקות.';
    case 'form_not_published':
    case 'form_unavailable':
      return 'הטופס הזה אינו זמין כרגע למילוי. נא לבקש קישור חדש.';
    case 'missing_required_answers':
      return 'חסרות תשובות לשאלות חובה. אם הכול מולא, ייתכן שהטופס עודכן: יש לרענן את הדף ולבדוק שוב.';
    case 'answers_too_large':
      return 'התשובות ארוכות מדי. יש לקצר אותן ולשלוח שוב.';
    default:
      return 'שליחת הטופס נכשלה. אפשר לנסות שוב בעוד כמה דקות.';
  }
}

function mapPublicFormSubmitErrorMessage(code) {
  switch (String(code || '').trim()) {
    case 'submission_not_found':
      return 'לא מצאנו את הטופס הזה. אפשר לפתוח שוב את הקישור או לבקש קישור חדש מהארגון.';
    case 'invalid_or_expired_otp':
    case 'invalid_or_expired_token':
      return 'פרטי הגישה אינם תקינים או שפג תוקפם. אפשר לחזור למסך האימות ולנסות שוב.';
    case 'failed_to_submit':
    case 'failed_to_save_answers':
      return 'לא הצלחנו לשמור את המענה כרגע. אפשר לנסות שוב בעוד כמה דקות.';
    case 'form_not_published':
    case 'form_unavailable':
      return 'הטופס הזה אינו זמין כרגע למילוי. נא לבקש קישור חדש.';
    case 'missing_required_answers':
      return 'חסרות תשובות לשאלות חובה. אם הכול מולא, ייתכן שהטופס עודכן: יש לרענן את הדף ולבדוק שוב.';
    case 'answers_too_large':
      return 'התשובות ארוכות מדי. יש לקצר אותן ולשלוח שוב.';
    default:
      return 'שליחת הטופס נכשלה. אפשר לנסות שוב בעוד כמה דקות.';
  }
}

function mapOtpErrorMessage(code) {
  switch (String(code || '').trim()) {
    case 'invalid or expired token':
    case 'invalid_or_expired_token':
    case 'invalid_or_expired_otp':
    case 'קוד האימות שגוי או שפג תוקפו':
    case 'מזהה או קוד אימות שגויים':
      return 'פרטי הגישה אינם תקינים. יש לבדוק את מזהה הגישה וקוד האימות ולנסות שוב.';
    default:
      return 'לא הצלחנו לאמת את הפרטים. אפשר לנסות שוב או ליצור קשר עם הארגון.';
  }
}

function resolvePublicApiErrorMessage(payload, status, mapMessage) {
  const supportCode = String(payload?.error_id || payload?.support_code || '').trim();
  if (Number(status) >= 500 && supportCode) {
    return `הפעולה נכשלה. קוד תמיכה: ${supportCode}`;
  }
  return mapMessage(payload?.message || payload?.error);
}

// An answer of the server, already in words for the person filling the form. Any other failure is a
// request that never reached it.
class PublicFormError extends Error {
  constructor(message, payload) {
    super(message);
    this.alreadySent = payload?.message === 'submission_already_finalized';
  }
}

const ALREADY_SENT_MESSAGE = 'הטופס כבר נשלח, ואין צורך לשלוח אותו שוב. לעדכון פרטים יש לפנות לארגון.';

function publicErrorText(error) {
  return error instanceof PublicFormError
    ? error.message
    : 'אין חיבור לשרת. יש לבדוק את החיבור לאינטרנט ולנסות שוב. מה שמולא בטופס נשאר.';
}

const LEGAL_NOTICE_DISMISSED_KEY = 'reinex_submit_legal_notice_dismissed';

function RequiredLabel({ id, htmlFor, children, required = false }) {
  return (
    <Label id={id} htmlFor={htmlFor} className="text-sm font-medium text-slate-800">
      {children}
      {required ? <span aria-hidden="true" className="ms-1 text-red-600">*</span> : null}
    </Label>
  );
}

function FieldError({ name, message }) {
  return message ? <p id={`invite-error-${name}`} className="text-xs text-red-600">{message}</p> : null;
}

function getPublicInputClass(hasError) {
  return `h-11 rounded-xl border bg-white px-3 text-sm shadow-sm transition-colors ${
    hasError ? 'border-red-300 focus-visible:ring-red-300' : 'border-slate-200 focus-visible:ring-primary/30'
  }`;
}

export default function SubmitFormPage() {
  const [searchParams] = useSearchParams();
  const [step, setStep] = useState('login');
  const [submissionMode, setSubmissionMode] = useState('otp');
  const [identityNumber, setIdentityNumber] = useState('');
  const [otp, setOtp] = useState('');
  const [submissionId, setSubmissionId] = useState('');
  const [formSchema, setFormSchema] = useState(normalizeFormSchema({}));
  const [visibilityRules, setVisibilityRules] = useState([]);
  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formFor, setFormFor] = useState(''); // the organization and the client the form is about
  const [answers, setAnswers] = useState({});
  const [customValidationErrors, setCustomValidationErrors] = useState({});
  const [inviteToken, setInviteToken] = useState('');
  const [inviteFlow, setInviteFlow] = useState('');
  const [inviteServiceName, setInviteServiceName] = useState('');
  const [inviteRequiredFormLabel, setInviteRequiredFormLabel] = useState('');
  const [inviteConfig, setInviteConfig] = useState({
    primaryServiceId: '',
    allowAdditionalServices: false,
    serviceOptions: [],
  });
  const [intakeValues, setIntakeValues] = useState({
    studentFirstName: '',
    studentLastName: '',
    contactName: '',
    contactLastName: '',
    contactRelationship: '',
    identityNumber: '',
    phone: '',
    email: '',
    additionalServiceIds: [],
    preferredDays: [],
    preferredTimesByDay: {},
    paymentPathIntent: 'unsure',
    hmoApprovalStatus: '',
    hmoProviderName: '',
    notes: '',
  });
  const [showInviteValidation, setShowInviteValidation] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitLoading, setSubmitLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [showLegalNotice, setShowLegalNotice] = useState(false);
  // Counts refused submits. The button is at the bottom of a long form, so each one moves the
  // screen to the first field to complete, or to the message at the top.
  const [refusedSubmits, setRefusedSubmits] = useState(0);
  const messageRef = useRef(null);
  const openFormRef = useRef(null);
  // Under which name this form's answers are kept in the tab until they are sent.
  const draftId = submissionId || inviteToken;
  const [draftRestored, setDraftRestored] = useState(false);
  const emptyForm = useRef(null);
  const startedFrom = useRef('');

  /** Opens the form with what was already filled in this tab, if anything was. */
  const fillForm = (id, schema, intake = null) => {
    const emptyAnswers = buildInitialAnswers(schema);
    emptyForm.current = { answers: emptyAnswers, intake };
    const draft = readAnswersDraft(id, schema);
    setDraftRestored(Boolean(draft));
    setAnswers({ ...emptyAnswers, ...draft?.answers });
    if (intake) setIntakeValues({ ...intake, ...draft?.intake });
  };

  const startOver = () => {
    clearAnswersDraft(draftId);
    setDraftRestored(false);
    setAnswers(emptyForm.current?.answers || {});
    if (emptyForm.current?.intake) setIntakeValues(emptyForm.current.intake);
    startedFrom.current = JSON.stringify([emptyForm.current?.answers || {}, emptyForm.current?.intake || intakeValues]);
  };

  const canVerify = Boolean(identityNumber.trim() && otp.trim().length === 6);

  const title = useMemo(() => {
    if (step === 'done') return 'הטופס נשלח בהצלחה';
    if (step === 'sent') return 'הטופס כבר נשלח';
    if (step === 'form') {
      if (submissionMode === 'invite') return formName || (inviteFlow === 'required_form' ? 'טופס חובה' : 'טופס הצטרפות לרשימת המתנה');
      return formName || 'מילוי טופס';
    }
    return 'אימות פרטי תלמיד';
  }, [formName, inviteFlow, step, submissionMode]);

  const description = useMemo(() => {
    if (step === 'done') return 'תודה רבה, הטופס התקבל במערכת.';
    if (step === 'sent') return '';
    if (step === 'form') {
      if (submissionMode === 'invite') {
        if (inviteFlow === 'required_form') return formDescription || 'נא למלא את הטופס ולשלוח.';
        return formDescription || 'נא למלא את פרטי ההמתנה ולשלוח.';
      }
      return 'נא למלא את כל הפרטים הנדרשים ולשלוח.';
    }
    return 'יש להזין מזהה גישה וקוד אימות כדי להמשיך.';
  }, [formDescription, inviteFlow, step, submissionMode]);

  const inviteValidationErrors = useMemo(
    () => (submissionMode === 'invite' && inviteFlow !== 'required_form' ? validateInviteIntake(intakeValues) : {}),
    [intakeValues, inviteFlow, submissionMode],
  );
  const inviteError = (name) => (showInviteValidation && inviteValidationErrors[name]) || '';
  // Every field that uses this is required.
  const fieldA11y = (name) => ({
    'aria-required': true,
    'aria-invalid': inviteError(name) ? true : undefined,
    'aria-describedby': inviteError(name) ? `invite-error-${name}` : undefined,
  });
  const visibilityEvaluationAnswers = useMemo(
    () => (submissionMode === 'invite' && inviteFlow !== 'required_form' ? buildWaitingListEvaluationAnswers(intakeValues, answers) : answers),
    [answers, intakeValues, inviteFlow, submissionMode],
  );
  const visibleCustomSections = useMemo(
    () => getVisibleSections(formSchema, visibilityRules, visibilityEvaluationAnswers),
    [formSchema, visibilityEvaluationAnswers, visibilityRules],
  );

  useEffect(() => {
    if (Object.keys(customValidationErrors).length > 0) {
      setCustomValidationErrors(validateVisibleAnswers(visibleCustomSections, answers));
    }
  }, [answers, customValidationErrors, visibleCustomSections]);

  useEffect(() => {
    setCustomValidationErrors({});
  }, [submissionId, inviteToken, formSchema]);

  useEffect(() => {
    if (refusedSubmits > 0 && !focusFirstInvalidField()) {
      messageRef.current?.scrollIntoView({ block: 'center' });
      messageRef.current?.focus({ preventScroll: true });
    }
  }, [refusedSubmits]);

  useEffect(() => {
    if (step === 'done') window.scrollTo({ top: 0 });
  }, [step]);

  useEffect(() => {
    try {
      const dismissed = window?.localStorage?.getItem(LEGAL_NOTICE_DISMISSED_KEY) === '1';
      setShowLegalNotice(!dismissed);
    } catch {
      setShowLegalNotice(true);
    }
  }, []);

  useEffect(() => {
    const invite = String(searchParams.get('invite') || searchParams.get('invite_token') || '').trim();
    if (!invite) {
      return;
    }

    let cancelled = false;

    const loadInvite = async () => {
      setLoading(true);
      setError('');
      setShowInviteValidation(false);
      setSubmissionMode('invite');
      try {
        const response = await fetch(`/api/invite-load?invite=${encodeURIComponent(invite)}`);
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new PublicFormError(resolvePublicApiErrorMessage(payload, response.status, mapInviteLoadErrorMessage));
        }
        if (cancelled) return;

        const flow = String(payload?.flow || '');
        setInviteToken(String(payload?.invite_token || invite));
        setInviteFlow(flow);
        setSubmissionId(String(payload?.submission_id || ''));
        const normalizedSchema = normalizeFormSchema(payload?.form_schema || {});
        setFormSchema(normalizedSchema);
        setVisibilityRules(normalizeVisibilityRules(payload?.visibility_rules));
        const formId = String(payload?.submission_id || payload?.invite_token || invite);
        setFormName(String(payload?.form_name || ''));
        setFormDescription(String(payload?.form_description || ''));

        if (flow === 'required_form') {
          setInviteServiceName(String(payload?.service_name || ''));
          setInviteRequiredFormLabel(String(payload?.required_form_label || ''));
          fillForm(formId, normalizedSchema, {
            ...intakeValues,
            studentFirstName: String(payload?.prospect?.first_name || ''),
            studentLastName: String(payload?.prospect?.last_name || ''),
            identityNumber: String(payload?.prospect?.identity_number || ''),
            phone: String(payload?.prospect?.phone || ''),
            email: String(payload?.prospect?.email || ''),
          });
        } else {
          setInviteConfig({
            primaryServiceId: String(payload?.intake_config?.primary_service_id || ''),
            allowAdditionalServices: Boolean(payload?.intake_config?.allow_additional_services),
            serviceOptions: Array.isArray(payload?.intake_config?.service_options) ? payload.intake_config.service_options : [],
          });
          fillForm(formId, normalizedSchema, {
            ...intakeValues,
            studentFirstName: String(payload?.prospect?.student_first_name || ''),
            studentLastName: String(payload?.prospect?.student_last_name || ''),
            contactName: String(payload?.prospect?.contact_name || ''),
            contactLastName: String(payload?.prospect?.contact_last_name || ''),
            contactRelationship: String(payload?.prospect?.contact_relationship || ''),
            identityNumber: String(payload?.prospect?.identity_number || ''),
            phone: String(payload?.prospect?.phone || ''),
            email: String(payload?.prospect?.email || ''),
            paymentPathIntent: 'unsure',
            hmoApprovalStatus: '',
            hmoProviderName: '',
            preferredDays: [],
            preferredTimesByDay: {},
            additionalServiceIds: [],
            notes: '',
          });
        }
        setStep('form');
      } catch (loadError) {
        if (!cancelled) {
          setError(publicErrorText(loadError));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadInvite();

    return () => {
      cancelled = true;
    };
    // The empty intake values are read once, when the link is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  useEffect(() => {
    const prefilledOtp = String(searchParams.get('otp') || '').replace(/\D/g, '').slice(0, 6);

    if (prefilledOtp) {
      setOtp((prev) => prev || prefilledOtp);
    }

    // A link that names its form opens it at once. The code must be typed only when that fails.
    const linkedSubmission = String(searchParams.get('submission') || '').trim();
    if (linkedSubmission && prefilledOtp.length === 6) {
      void openFormRef.current({ submission_id: linkedSubmission, otp: prefilledOtp });
    }
  }, [searchParams]);

  // Until they are sent the answers are only in this tab, so closing a started form asks first.
  const filled = JSON.stringify([answers, intakeValues]);
  useEffect(() => {
    if (step === 'form') startedFrom.current = draftRestored ? '' : filled;
    if (step === 'done' || step === 'sent') clearAnswersDraft(draftId);
    // Only the values the form opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);
  useEffect(() => {
    if (step !== 'form' || startedFrom.current === filled) return undefined;
    saveAnswersDraft(draftId, { schema: formSchema, answers, intake: submissionMode === 'invite' ? intakeValues : null });
    const askFirst = (event) => event.preventDefault();
    window.addEventListener('beforeunload', askFirst);
    return () => window.removeEventListener('beforeunload', askFirst);
    // `filled` stands for the answers and the intake values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filled, step]);

  const dismissLegalNotice = () => {
    setShowLegalNotice(false);
    try {
      window?.localStorage?.setItem(LEGAL_NOTICE_DISMISSED_KEY, '1');
    } catch {
      // no-op
    }
  };

  const showAlreadySent = () => {
    setSuccessMessage(ALREADY_SENT_MESSAGE);
    setStep('sent');
  };

  const handleVerify = (event) => {
    event.preventDefault();
    if (canVerify) void openForm({ identity_number: identityNumber, otp });
  };

  const openForm = async (access) => {
    setLoading(true);
    setError('');

    try {
      const response = await fetch('/api/form-submissions/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(access),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new PublicFormError(resolvePublicApiErrorMessage(payload, response.status, mapOtpErrorMessage), payload);
      }

      setSubmissionId(String(payload?.submission_id || submissionId || ''));
      const normalizedSchema = normalizeFormSchema(payload?.form_schema || {});
      setFormSchema(normalizedSchema);
      setVisibilityRules(normalizeVisibilityRules(payload?.visibility_rules));
      fillForm(String(payload?.submission_id || submissionId || ''), normalizedSchema);
      setFormName(String(payload?.form_name || ''));
      setFormDescription(String(payload?.form_description || ''));
      setFormFor([payload?.organization_name, payload?.client_first_name && `הטופס עבור ${payload.client_first_name}`].filter(Boolean).join(' · '));
      setStep('form');
    } catch (verifyError) {
      if (verifyError?.alreadySent) {
        clearAnswersDraft(access.submission_id);
        showAlreadySent();
        return;
      }
      console.error('Verify failed', verifyError);
      setError(publicErrorText(verifyError));
    } finally {
      setLoading(false);
    }
  };

  openFormRef.current = openForm;

  const refuseSubmit = (message) => {
    setError(message);
    setRefusedSubmits((count) => count + 1);
  };

  const handleSubmitForm = async () => {
    const nextCustomValidationErrors = validateVisibleAnswers(visibleCustomSections, answers);
    setCustomValidationErrors(nextCustomValidationErrors);

    if (submissionMode === 'invite' && inviteFlow === 'required_form') {
      if (!inviteToken) {
        refuseSubmit('הקישור לא נטען במלואו. יש לפתוח אותו מחדש.');
        return;
      }
      if (Object.keys(nextCustomValidationErrors).length > 0) {
        refuseSubmit('יש להשלים את כל השאלות הנדרשות לפני שליחת הטופס.');
        return;
      }

      setSubmitLoading(true);
      setError('');

      try {
        const response = await fetch('/api/student-required-forms/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invite_token: inviteToken, answers: answers || {} }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new PublicFormError(resolvePublicApiErrorMessage(payload, response.status, mapInviteSubmitErrorMessage));
        }
        setSuccessMessage('הטופס נקלט בהצלחה. אפשר לסגור את החלון.');
        setStep('done');
        return;
      } catch (submitError) {
        console.error('Required form submit failed', submitError);
        refuseSubmit(publicErrorText(submitError));
      } finally {
        setSubmitLoading(false);
      }
      return;
    }

    if (submissionMode === 'invite') {
      if (!inviteToken) {
        refuseSubmit('הקישור לא נטען במלואו. יש לפתוח אותו מחדש.');
        return;
      }
      setShowInviteValidation(true);

      if (Object.keys(inviteValidationErrors).length > 0) {
        refuseSubmit('יש להשלים את כל שדות החובה המסומנים לפני שליחת הטופס.');
        return;
      }
      if (Object.keys(nextCustomValidationErrors).length > 0) {
        refuseSubmit('יש להשלים את כל השאלות הנדרשות לפני שליחת הטופס.');
        return;
      }

      setSubmitLoading(true);
      setError('');

      try {
        const response = await fetch('/api/waiting-list-intake/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            invite_token: inviteToken,
            intake: {
              student_first_name: intakeValues.studentFirstName,
              student_last_name: intakeValues.studentLastName,
              contact_name: intakeValues.contactRelationship === 'self' ? '' : intakeValues.contactName,
              contact_last_name: intakeValues.contactRelationship === 'self' ? '' : intakeValues.contactLastName,
              contact_relationship: intakeValues.contactRelationship,
              identity_number: intakeValues.identityNumber,
              phone: intakeValues.phone,
              email: intakeValues.email,
              requested_additional_service_ids: inviteConfig.allowAdditionalServices ? intakeValues.additionalServiceIds : [],
              preferred_days: intakeValues.preferredDays,
              preferred_times: serializePreferredTimes(intakeValues.preferredTimesByDay),
              payment_path_intent: intakeValues.paymentPathIntent,
              hmo_approval_status: intakeValues.paymentPathIntent === 'hmo' ? intakeValues.hmoApprovalStatus : undefined,
              hmo_provider_name: intakeValues.paymentPathIntent === 'hmo' ? intakeValues.hmoProviderName : undefined,
              notes: intakeValues.notes,
            },
            custom_answers: answers || {},
          }),
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new PublicFormError(resolvePublicApiErrorMessage(payload, response.status, mapInviteSubmitErrorMessage));
        }

        setSuccessMessage('הטופס נקלט בהצלחה. נחזור אליכם בהקדם.');
        setStep('done');
        return;
      } catch (submitError) {
        console.error('Waiting-list intake submit failed', submitError);
        refuseSubmit(publicErrorText(submitError));
      } finally {
        setSubmitLoading(false);
      }
      return;
    }

    if (!submissionId) {
      refuseSubmit('הטופס לא נטען במלואו. יש לפתוח מחדש את הקישור שנשלח.');
      return;
    }
    if (Object.keys(nextCustomValidationErrors).length > 0) {
      refuseSubmit('יש להשלים את כל השאלות הנדרשות לפני שליחת הטופס.');
      return;
    }

    setSubmitLoading(true);
    setError('');

    try {
      const response = await fetch('/api/form-submissions/submit', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          submission_id: submissionId,
          otp,
          answers: answers || {},
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new PublicFormError(resolvePublicApiErrorMessage(payload, response.status, mapPublicFormSubmitErrorMessage), payload);
      }

      setSuccessMessage('הטופס נקלט בהצלחה. אפשר לסגור את החלון.');
      setStep('done');
    } catch (submitError) {
      if (submitError?.alreadySent) {
        showAlreadySent();
        return;
      }
      console.error('Submit failed', submitError);
      refuseSubmit(publicErrorText(submitError));
    } finally {
      setSubmitLoading(false);
    }
  };

  const toggleAdditionalService = (serviceId, checked) => {
    setIntakeValues((prev) => ({
      ...prev,
      additionalServiceIds: checked
        ? Array.from(new Set([...prev.additionalServiceIds, serviceId]))
        : prev.additionalServiceIds.filter((value) => value !== serviceId),
    }));
  };

  const togglePreferredDay = (day) => {
    setIntakeValues((prev) => {
      const currentlySelected = prev.preferredDays.includes(day);
      const preferredDays = currentlySelected
        ? prev.preferredDays.filter((value) => value !== day)
        : [...prev.preferredDays, day].sort((a, b) => a - b);

      const preferredTimesByDay = { ...prev.preferredTimesByDay };
      if (currentlySelected) {
        delete preferredTimesByDay[day];
      } else if (!preferredTimesByDay[day]) {
        preferredTimesByDay[day] = [{ start: '', end: '' }];
      }

      return {
        ...prev,
        preferredDays,
        preferredTimesByDay,
      };
    });
  };

  const addPreferredRange = (day) => {
    setIntakeValues((prev) => ({
      ...prev,
      preferredTimesByDay: {
        ...prev.preferredTimesByDay,
        [day]: [...(prev.preferredTimesByDay[day] || []), { start: '', end: '' }],
      },
    }));
  };

  const updatePreferredRange = (day, index, field, value) => {
    setIntakeValues((prev) => ({
      ...prev,
      preferredTimesByDay: {
        ...prev.preferredTimesByDay,
        [day]: (prev.preferredTimesByDay[day] || []).map((range, rangeIndex) => (
          rangeIndex === index ? { ...range, [field]: value } : range
        )),
      },
    }));
  };

  const snapPreferredRangeToGrid = (day, index, field) => {
    setIntakeValues((prev) => ({
      ...prev,
      preferredTimesByDay: {
        ...prev.preferredTimesByDay,
        [day]: (prev.preferredTimesByDay[day] || []).map((range, rangeIndex) => (
          rangeIndex === index ? { ...range, [field]: ceilClockTimeToGrid(range?.[field]) } : range
        )),
      },
    }));
  };

  const removePreferredRange = (day, index) => {
    setIntakeValues((prev) => {
      const nextRanges = (prev.preferredTimesByDay[day] || []).filter((_, rangeIndex) => rangeIndex !== index);
      const preferredTimesByDay = { ...prev.preferredTimesByDay };
      if (nextRanges.length) {
        preferredTimesByDay[day] = nextRanges;
      } else {
        preferredTimesByDay[day] = [{ start: '', end: '' }];
      }
      return { ...prev, preferredTimesByDay };
    });
  };

  const primaryService = inviteConfig.serviceOptions.find((service) => service.id === inviteConfig.primaryServiceId) || null;

  return (
    <div className={`min-h-screen bg-slate-50 px-4 pt-8 ${showLegalNotice ? 'pb-64' : 'pb-8'}`} dir="rtl">
      <div className="mx-auto w-full max-w-2xl">
        <Card className="shadow-sm">
          <CardHeader>
            <CardTitle className="text-2xl flex items-center gap-2">
              {step === 'form' ? <FileCheck2 className="h-6 w-6" /> : <ShieldCheck className="h-6 w-6" />}
              {title}
            </CardTitle>
            {step === 'form' && formFor ? <p className="text-sm font-medium text-slate-700">{formFor}</p> : null}
            {description ? <CardDescription>{description}</CardDescription> : null}
          </CardHeader>

          <CardContent className="space-y-4">
            {error && !(step === 'login' && submissionMode === 'invite') && (
              <Alert ref={messageRef} tabIndex={-1}>
                <AlertDescription className="text-red-700">{error}</AlertDescription>
              </Alert>
            )}

            {step === 'login' && submissionMode === 'invite' && (
              <div className="space-y-4">
                {loading ? (
                  <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-slate-600">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    טוענים את הטופס...
                  </div>
                ) : (
                  <Alert>
                    <AlertDescription className="text-slate-700">
                      {error || 'לא ניתן לפתוח את קישור ההצטרפות. נא לבקש קישור חדש.'}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            )}

            {step === 'login' && submissionMode !== 'invite' && (
              <form className="space-y-4 rounded-2xl border border-slate-200 bg-slate-50/80 p-5" onSubmit={handleVerify}>
                <div className="space-y-2">
                  <RequiredLabel htmlFor="identity-number" required>מזהה גישה</RequiredLabel>
                  <Input
                    id="identity-number"
                    dir="ltr"
                    aria-required="true"
                    inputMode="numeric"
                    value={identityNumber}
                    onChange={(e) => setIdentityNumber(e.target.value.replace(/\D/g, ''))}
                    placeholder="12345678910"
                  />
                </div>

                <div className="space-y-2">
                  <RequiredLabel htmlFor="otp" required>קוד אימות</RequiredLabel>
                  <Input
                    id="otp"
                    dir="ltr"
                    aria-required="true"
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                  />
                </div>

                <Button type="submit" className="w-full gap-2" disabled={loading || !canVerify}>
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  כניסה לטופס
                </Button>
              </form>
            )}

            {step === 'form' && (
              <div className="space-y-5">
                {draftRestored ? (
                  <div role="status" className="flex flex-wrap items-center justify-between gap-x-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1 text-sm text-slate-700" data-draft-restored>
                    <span>התשובות שמילאתם קודם נשמרו.</span>
                    <Button type="button" variant="link" className="px-1" onClick={startOver}>מילוי מההתחלה</Button>
                  </div>
                ) : null}
                {submissionMode === 'invite' && inviteFlow === 'required_form' && (
                  <div className="rounded-3xl border border-amber-200 bg-gradient-to-br from-amber-50 via-white to-slate-50 p-5 shadow-sm">
                    <div className="flex items-start gap-3">
                      <div className="rounded-2xl bg-amber-100 p-3 text-amber-700">
                        <ClipboardList className="h-5 w-5" />
                      </div>
                      <div className="space-y-1">
                        <h3 className="text-base font-semibold text-slate-900">{inviteRequiredFormLabel || 'טופס חובה'}</h3>
                        {inviteServiceName ? (
                          <p className="text-sm text-slate-600">שירות: <strong>{inviteServiceName}</strong></p>
                        ) : null}
                      </div>
                    </div>
                  </div>
                )}
                {submissionMode === 'invite' && inviteFlow !== 'required_form' && (
                  <div className="space-y-5">
                    <div className="rounded-3xl border border-slate-200 bg-gradient-to-br from-white via-slate-50 to-slate-100 p-5 shadow-sm">
                      <div className="flex items-start gap-3">
                        <div className="rounded-2xl bg-primary/10 p-3 text-primary">
                          <UserRound className="h-5 w-5" />
                        </div>
                        <div className="space-y-1">
                          <h3 className="text-base font-semibold text-slate-900">פרטי הצטרפות לרשימת ההמתנה</h3>
                          <p className="text-sm text-slate-600">נשמח להכיר את התלמיד/ה ולבדוק התאמה לשיבוץ.</p>
                        </div>
                      </div>
                      {primaryService ? (
                        <div className="mt-4 rounded-2xl border border-primary/10 bg-primary/5 px-4 py-3 text-sm text-slate-700">
                          שירות מבוקש: <strong>{primaryService.name}</strong>
                        </div>
                      ) : null}
                    </div>

                    <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="mb-4 flex items-center gap-3">
                        <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                          <ClipboardList className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-semibold text-slate-900">פרטי תלמיד/ה</h4>
                          <p className="text-xs text-slate-500">שדות החובה מסומנים בכוכבית.</p>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-student-first-name" required>שם פרטי של התלמיד/ה</RequiredLabel>
                          <Input
                            id="invite-student-first-name"
                            value={intakeValues.studentFirstName}
                            onChange={(e) => setIntakeValues((prev) => ({ ...prev, studentFirstName: e.target.value }))}
                            placeholder="שם פרטי"
                            {...fieldA11y('studentFirstName')}
                            className={getPublicInputClass(Boolean(inviteError('studentFirstName')))}
                          />
                          <FieldError name="studentFirstName" message={inviteError('studentFirstName')} />
                        </div>
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-student-last-name" required>שם משפחה של התלמיד/ה</RequiredLabel>
                          <Input
                            id="invite-student-last-name"
                            value={intakeValues.studentLastName}
                            onChange={(e) => setIntakeValues((prev) => ({ ...prev, studentLastName: e.target.value }))}
                            placeholder="שם משפחה"
                            {...fieldA11y('studentLastName')}
                            className={getPublicInputClass(Boolean(inviteError('studentLastName')))}
                          />
                          <FieldError name="studentLastName" message={inviteError('studentLastName')} />
                        </div>
                      </div>

                      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-identity-number" required>מספר זהות</RequiredLabel>
                          <Input
                            id="invite-identity-number"
                            inputMode="numeric"
                            value={intakeValues.identityNumber}
                            onChange={(e) => setIntakeValues((prev) => ({ ...prev, identityNumber: e.target.value.replace(/\D/g, '') }))}
                            placeholder="מספר זהות של התלמיד/ה"
                            {...fieldA11y('identityNumber')}
                            className={getPublicInputClass(Boolean(inviteError('identityNumber')))}
                          />
                          <FieldError name="identityNumber" message={inviteError('identityNumber')} />
                        </div>
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-contact-relationship" required>קרבה לתלמיד/ה</RequiredLabel>
                          <select
                            id="invite-contact-relationship"
                            {...fieldA11y('contactRelationship')}
                            className={`h-11 w-full rounded-xl border bg-white px-3 text-sm shadow-sm ${inviteError('contactRelationship') ? 'border-red-300' : 'border-slate-200'}`}
                            value={intakeValues.contactRelationship}
                            onChange={(e) => setIntakeValues((prev) => ({
                              ...prev,
                              contactRelationship: e.target.value,
                              contactName: e.target.value === 'self' ? '' : prev.contactName,
                              contactLastName: e.target.value === 'self' ? '' : prev.contactLastName,
                            }))}
                          >
                            {CONTACT_RELATIONSHIP_OPTIONS.map((option) => (
                              <option key={option.value || 'empty'} value={option.value}>{option.label}</option>
                            ))}
                          </select>
                          <FieldError name="contactRelationship" message={inviteError('contactRelationship')} />
                        </div>
                      </div>

                      {intakeValues.contactRelationship && intakeValues.contactRelationship !== 'self' && (
                        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                          <div className="space-y-2">
                            <RequiredLabel htmlFor="invite-contact-name" required>שם פרטי של איש הקשר</RequiredLabel>
                            <Input
                              id="invite-contact-name"
                              value={intakeValues.contactName}
                              onChange={(e) => setIntakeValues((prev) => ({ ...prev, contactName: e.target.value }))}
                              placeholder="שם פרטי"
                              {...fieldA11y('contactName')}
                              className={getPublicInputClass(Boolean(inviteError('contactName')))}
                            />
                            <FieldError name="contactName" message={inviteError('contactName')} />
                          </div>
                          <div className="space-y-2">
                            <RequiredLabel htmlFor="invite-contact-last-name">שם משפחה של איש הקשר</RequiredLabel>
                            <Input
                              id="invite-contact-last-name"
                              value={intakeValues.contactLastName}
                              onChange={(e) => setIntakeValues((prev) => ({ ...prev, contactLastName: e.target.value }))}
                              placeholder="שם משפחה (רשות)"
                              className={getPublicInputClass(false)}
                            />
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="mb-4 flex items-center gap-3">
                        <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                          <PhoneCall className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-semibold text-slate-900">פרטי התקשרות</h4>
                          <p className="text-xs text-slate-500">כדי שנוכל לחזור אליכם ולעדכן על המשך התהליך.</p>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-phone">טלפון</RequiredLabel>
                          <Input
                            id="invite-phone"
                            type="tel"
                            dir="ltr"
                            autoComplete="tel"
                            value={intakeValues.phone}
                            onChange={(e) => setIntakeValues((prev) => ({ ...prev, phone: e.target.value }))}
                            placeholder="05X-XXXXXXX"
                            className={getPublicInputClass(false)}
                          />
                        </div>
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="invite-email">אימייל</RequiredLabel>
                          <Input
                            id="invite-email"
                            type="email"
                            dir="ltr"
                            autoComplete="email"
                            value={intakeValues.email}
                            onChange={(e) => setIntakeValues((prev) => ({ ...prev, email: e.target.value }))}
                            placeholder="name@example.com"
                            className={getPublicInputClass(false)}
                          />
                        </div>
                      </div>
                    </div>

                    {inviteConfig.allowAdditionalServices && inviteConfig.serviceOptions.length > 1 && (
                      <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                        <div className="mb-4 flex items-center gap-3">
                          <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                            <CheckCircle2 className="h-5 w-5" />
                          </div>
                          <div>
                            <h4 className="text-sm font-semibold text-slate-900">שירותים נוספים</h4>
                            <p className="text-xs text-slate-500">אפשר לסמן עוד שירותים שמעניינים אתכם, מעבר לשירות הראשי.</p>
                          </div>
                        </div>
                        <div className="space-y-2 rounded-2xl border border-slate-200 bg-slate-50 p-3">
                          {inviteConfig.serviceOptions
                            .filter((service) => service.id !== inviteConfig.primaryServiceId)
                            .map((service) => (
                              <label key={service.id} className="flex items-center gap-3 rounded-xl bg-white px-3 py-3 text-sm text-slate-700 shadow-sm">
                                <Checkbox
                                  checked={intakeValues.additionalServiceIds.includes(service.id)}
                                  onCheckedChange={(checked) => toggleAdditionalService(service.id, checked === true)}
                                />
                                <span>{service.name}</span>
                              </label>
                            ))}
                        </div>
                      </div>
                    )}

                    <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="mb-4 flex items-center gap-3">
                        <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                          <CalendarClock className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-semibold text-slate-900">זמינות מועדפת</h4>
                          <p className="text-xs text-slate-500">כך יהיה לנו קל יותר למצוא עבורכם שיבוץ מתאים.</p>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <RequiredLabel id="invite-days-label" required>ימי זמינות מועדפים</RequiredLabel>
                        <div
                          role="group"
                          tabIndex={-1}
                          aria-labelledby="invite-days-label"
                          aria-describedby={inviteError('preferredDays') ? 'invite-error-preferredDays' : undefined}
                          data-invalid={inviteError('preferredDays') ? 'true' : undefined}
                          className="flex flex-wrap gap-2"
                        >
                          {DAYS_OF_WEEK.map((day) => {
                            const selected = intakeValues.preferredDays.includes(day.value);
                            return (
                              <button
                                key={day.value}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => togglePreferredDay(day.value)}
                                className={`min-h-11 rounded-xl border px-3 py-2 text-sm shadow-sm transition-colors ${
                                  selected
                                    ? 'border-primary bg-primary text-white'
                                    : inviteError('preferredDays')
                                      ? 'border-red-300 bg-white text-slate-700 hover:border-red-300'
                                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                                }`}
                              >
                                {day.label}
                              </button>
                            );
                          })}
                        </div>
                        <p className="text-xs text-slate-500">יש לבחור לפחות יום אחד ולהגדיר עבורו טווח שעות מתאים.</p>
                        <FieldError name="preferredDays" message={inviteError('preferredDays')} />
                      </div>
                    </div>

                    {intakeValues.preferredDays.length > 0 && (
                      <div
                        role="group"
                        tabIndex={-1}
                        aria-labelledby="invite-times-label"
                        aria-describedby={inviteError('preferredTimes') ? 'invite-error-preferredTimes' : undefined}
                        data-invalid={inviteError('preferredTimes') ? 'true' : undefined}
                        className="space-y-3"
                      >
                        <RequiredLabel id="invite-times-label" required>טווחי שעות מועדפים</RequiredLabel>
                        {intakeValues.preferredDays.map((day) => {
                          const dayInfo = DAYS_OF_WEEK.find((entry) => entry.value === day);
                          const ranges = intakeValues.preferredTimesByDay[day] || [{ start: '', end: '' }];
                          return (
                            <div key={day} className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                              <div className="mb-3 text-sm font-medium text-slate-700">{dayInfo?.label || day}</div>
                              <div className="space-y-2">
                                {ranges.map((range, index) => (
                                  <div key={`${day}-${index}`} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                                    <Input
                                      type="time"
                                      step="900"
                                      aria-label={`משעה, יום ${dayInfo?.label || day}`}
                                      value={range.start}
                                      className={getPublicInputClass(false)}
                                      onChange={(e) => updatePreferredRange(day, index, 'start', e.target.value)}
                                      onBlur={() => snapPreferredRangeToGrid(day, index, 'start')}
                                    />
                                    <span className="text-sm text-slate-500">עד</span>
                                    <Input
                                      type="time"
                                      step="900"
                                      aria-label={`עד שעה, יום ${dayInfo?.label || day}`}
                                      value={range.end}
                                      className={getPublicInputClass(false)}
                                      onChange={(e) => updatePreferredRange(day, index, 'end', e.target.value)}
                                      onBlur={() => snapPreferredRangeToGrid(day, index, 'end')}
                                    />
                                    {ranges.length > 1 && (
                                      <Button type="button" variant="outline" onClick={() => removePreferredRange(day, index)}>
                                        הסרה
                                      </Button>
                                    )}
                                  </div>
                                ))}
                              </div>
                              <div className="mt-3">
                                <Button type="button" variant="outline" onClick={() => addPreferredRange(day)}>
                                  הוספת טווח
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                        <p className="text-xs text-slate-500">לכל יום שנבחר צריך להיות לפחות טווח שעות מלא אחד.</p>
                        <FieldError name="preferredTimes" message={inviteError('preferredTimes')} />
                      </div>
                    )}

                    <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                      <div className="mb-4 flex items-center gap-3">
                        <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                          <WalletCards className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-semibold text-slate-900">פרטי מימון</h4>
                          <p className="text-xs text-slate-500">המידע יעזור לנו להבין איך להמשיך את התהליך מולכם.</p>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <RequiredLabel htmlFor="payment-path-intent">סוג תשלום מבוקש</RequiredLabel>
                          <select
                            id="payment-path-intent"
                            className="h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm shadow-sm"
                            value={intakeValues.paymentPathIntent}
                            onChange={(e) => setIntakeValues((prev) => ({
                              ...prev,
                              paymentPathIntent: e.target.value,
                              hmoApprovalStatus: e.target.value === 'hmo' ? prev.hmoApprovalStatus : '',
                              hmoProviderName: e.target.value === 'hmo' ? prev.hmoProviderName : '',
                            }))}
                          >
                            {PAYMENT_PATH_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </select>
                        </div>
                        {intakeValues.paymentPathIntent === 'hmo' && (
                          <>
                            <div className="space-y-2">
                              <RequiredLabel htmlFor="hmo-provider-name" required>שם הגורם המממן</RequiredLabel>
                              <Input
                                id="hmo-provider-name"
                                value={intakeValues.hmoProviderName}
                                onChange={(e) => setIntakeValues((prev) => ({ ...prev, hmoProviderName: e.target.value }))}
                                placeholder="למשל: כללית"
                                {...fieldA11y('hmoProviderName')}
                                className={getPublicInputClass(Boolean(inviteError('hmoProviderName')))}
                              />
                              <FieldError name="hmoProviderName" message={inviteError('hmoProviderName')} />
                            </div>
                            <div className="space-y-2">
                              <RequiredLabel htmlFor="hmo-approval-status" required>סטטוס אישור גורם מממן</RequiredLabel>
                              <select
                                id="hmo-approval-status"
                                {...fieldA11y('hmoApprovalStatus')}
                                className={`h-11 w-full rounded-xl border bg-white px-3 text-sm shadow-sm ${inviteError('hmoApprovalStatus') ? 'border-red-300' : 'border-slate-200'}`}
                                value={intakeValues.hmoApprovalStatus}
                                onChange={(e) => setIntakeValues((prev) => ({ ...prev, hmoApprovalStatus: e.target.value }))}
                              >
                                {HMO_APPROVAL_OPTIONS.map((option) => (
                                  <option key={option.value || 'empty'} value={option.value}>{option.label}</option>
                                ))}
                              </select>
                              <FieldError name="hmoApprovalStatus" message={inviteError('hmoApprovalStatus')} />
                            </div>
                          </>
                        )}
                      </div>

                      <div className="mt-4 space-y-2">
                        <RequiredLabel htmlFor="invite-notes">הערות נוספות</RequiredLabel>
                        <Textarea
                          id="invite-notes"
                          value={intakeValues.notes}
                          onChange={(e) => setIntakeValues((prev) => ({ ...prev, notes: e.target.value }))}
                          rows={4}
                          placeholder="פרטים נוספים שחשוב שנדע"
                          className="min-h-[120px] rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm shadow-sm"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {inviteFlow === 'required_form' ? (
                  <form
                    className="space-y-5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSubmitForm();
                    }}
                  >
                    <SectionedFormRenderer
                      schema={formSchema}
                      visibilityRules={visibilityRules}
                      answers={answers}
                      evaluationAnswers={visibilityEvaluationAnswers}
                      onAnswersChange={setAnswers}
                      validationErrors={customValidationErrors}
                    />
                    <div className="pt-2">
                      <Button type="submit" className="h-11 w-full gap-2 rounded-xl" disabled={submitLoading}>
                        {submitLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        שליחת הטופס
                      </Button>
                    </div>
                  </form>
                ) : (
                  <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
                    {visibleCustomSections.length > 0 ? (
                      <div className="mb-4 flex items-center gap-3">
                        <div className="rounded-2xl bg-slate-100 p-3 text-slate-700">
                          <FileCheck2 className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-semibold text-slate-900">{submissionMode === 'invite' ? 'שאלות נוספות' : 'שאלות הטופס'}</h4>
                          <p className="text-xs text-slate-500">שדות החובה מסומנים בכוכבית.</p>
                        </div>
                      </div>
                    ) : null}
                    <form
                      className="space-y-4"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleSubmitForm();
                      }}
                    >
                      <SectionedFormRenderer
                        schema={formSchema}
                        visibilityRules={visibilityRules}
                        answers={answers}
                        evaluationAnswers={visibilityEvaluationAnswers}
                        onAnswersChange={setAnswers}
                        validationErrors={customValidationErrors}
                      />
                      <div className="pt-4">
                        <Button type="submit" className="h-11 w-full gap-2 rounded-xl" disabled={submitLoading}>
                          {submitLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                          שליחת הטופס
                        </Button>
                      </div>
                    </form>
                  </div>
                )}
              </div>
            )}

            {(step === 'done' || step === 'sent') && (
              <Alert>
                <AlertDescription className="text-emerald-700">{successMessage}</AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
      </div>

      {showLegalNotice && (
        <div className="fixed inset-x-0 bottom-3 z-20 px-4">
          <div className="mx-auto w-full max-w-2xl rounded-lg border border-slate-200 bg-white/95 px-3 py-2 shadow-md backdrop-blur">
            <div className="flex items-start gap-2 text-xs text-slate-700">
              <Info className="mt-0.5 h-4 w-4 flex-shrink-0 text-slate-500" />
              <p className="flex-1">
                המידע שתמסרו בטופס עשוי לכלול מידע אישי או מידע בעל רגישות מיוחדת. מסירת המידע נועדה לצורך טיפול בפנייה,
                ניהול השירות ותפעול הארגון. אין למסור מידע שאינו נדרש לצורך הפנייה. לפרטים נוספים ראו{' '}
                <a href="#/legal/privacy" className="font-semibold text-slate-900 underline">מדיניות הפרטיות</a>.
              </p>
              <Button type="button" variant="ghost" size="sm" className="h-10 px-3 text-xs" onClick={dismissLegalNotice}>
                הבנתי
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
