import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Pencil, Plus } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet.jsx';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import {
  buildAuthorizationDraft,
  buildEmptyAuthorizationForm,
  buildFormFromAuthorization,
  isAuthorizationFormEdited,
  restoreAuthorizationDraft,
  splitTracksByProvider,
} from '@/features/students/utils/hmo-authorization-form.js';
import CurrencyInput from '@/components/ui/CurrencyInput.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { todayKey } from '@/lib/local-time.js';
import { formatCurrency } from '@/lib/currency.js';
import { useAuth } from '@/auth/AuthContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { useMedicalProviders } from '@/features/students/hooks/useMedicalProviders.js';
import { clearSheetDraft, readSheetDraft, writeSheetDraft } from '@/features/finance/utils/sheetDraftStorage.js';
import { authorizationAmountForSave, effectiveAuthorizationAmount } from '@/features/finance/lib/hmo-authorization-amounts.js';

function formatDate(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric' }).format(new Date(value));
}

/** An active authorization past its last day covers nothing, so it reads as expired. */
function getStatusLabel(status, expiresAt) {
  if (status === 'active' && expiresAt && expiresAt < todayKey()) return 'פג תוקף';
  switch (status) {
    case 'active':
      return 'פעיל';
    case 'cancelled':
      return 'בוטל';
    case 'completed':
      return 'הושלם';
    case 'expired':
      return 'פג תוקף';
    default:
      return status || 'לא ידוע';
  }
}

// An authorization amount in the list: its own, or the track's today marked "לפי המסלול".
function AuthorizationAmount({ own, track }) {
  const { amount, followsTrack } = effectiveAuthorizationAmount(own, track);
  return (
    <div className="mt-1 font-semibold text-slate-900">
      {formatCurrency(amount)}
      {followsTrack ? <span className="ms-1 text-xs font-normal text-slate-500">לפי המסלול</span> : null}
    </div>
  );
}

function describePostCoverage(policy, amount) {
  if (policy === 'explicit_customer_charge') {
    return amount == null ? 'מחיר המשך חסר' : formatCurrency(amount);
  }
  if (policy === 'manual_block') {
    return 'חסימה להחלטה ידנית';
  }
  return 'מחיר שירות רגיל';
}

function getLessonCountDisplay(row) {
  const counts = row?.lesson_counts || null;
  return {
    consumed: Number(counts?.consumed_lessons || 0),
    reserved: Number(counts?.reserved_lessons || 0),
    available: Number(counts?.available_lessons_to_book || 0),
  };
}

function mapAuthorizationErrorMessage(code) {
  switch (String(code || '').trim()) {
    case 'missing_covered_customer_charge_amount':
      return 'חסר מחיר ללקוח בזמן הכיסוי: באישור או במסלול.';
    case 'missing_covered_insurer_claim_amount':
      return 'חסר סכום לגורם המממן בזמן הכיסוי: באישור או במסלול.';
    case 'missing_post_coverage_customer_charge_amount':
      return 'חסר מחיר המשך ללקוח.';
    case 'missing_valid_from':
      return 'יש להזין את תאריך תחילת האישור.';
    default:
      return 'שמירת האישור נכשלה.';
  }
}

// An empty amount follows the track (its amount on each lesson's date); the preview shows the
// track's amount today for it.
function buildPreview(form, track) {
  const coveredCustomerAmount = effectiveAuthorizationAmount(
    authorizationAmountForSave(form.coveredCustomerChargeAmount),
    track?.default_customer_charge_amount,
  ).amount;
  const coveredInsurerAmount = effectiveAuthorizationAmount(
    authorizationAmountForSave(form.coveredInsurerClaimAmount),
    track?.default_insurer_claim_amount,
  ).amount;
  const postCoverageCustomerAmount = effectiveAuthorizationAmount(
    authorizationAmountForSave(form.postCoverageCustomerChargeAmount),
    track?.default_post_coverage_customer_charge_amount,
  ).amount;

  let blockingReason = '';
  if (coveredCustomerAmount == null) {
    blockingReason = 'missing_covered_customer_charge_amount';
  } else if (coveredInsurerAmount == null) {
    blockingReason = 'missing_covered_insurer_claim_amount';
  } else if (form.postCoveragePolicy === 'explicit_customer_charge' && postCoverageCustomerAmount == null) {
    blockingReason = 'missing_post_coverage_customer_charge_amount';
  }

  return {
    coveredCustomerAmount,
    coveredInsurerAmount,
    postCoveragePolicy: form.postCoveragePolicy,
    postCoverageCustomerAmount,
    blockingReason,
  };
}

/**
 * The student's HMO authorizations: the list and the form that adds or edits one. A form that was
 * edited and left with X, Esc or a click outside is kept in the browser and comes back when the
 * same authorization is opened again, unless it was saved meanwhile. "ביטול" throws it away.
 */
export default function HmoAuthorizationManager({
  studentId,
  medicalProvider = '',
  services,
  canMutateBilling,
  onChanged = null,
}) {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const {
    providers,
    loadingProviders,
    providersError,
    providersNotice,
    loadProviders,
  } = useMedicalProviders();

  const [authorizations, setAuthorizations] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [isOpening, setIsOpening] = useState(false);
  const latest = useLatestRequest();
  const [saving, setSaving] = useState(false);
  // The open form: { draftKey, openedForm, version, draftRestored }, or null when it is closed.
  const [sheet, setSheet] = useState(null);
  const [cancelTargetId, setCancelTargetId] = useState('');
  const [form, setForm] = useState(() => buildEmptyAuthorizationForm());
  const isEdited = Boolean(sheet) && isAuthorizationFormEdited(form, sheet.openedForm);

  const availableTracks = useMemo(
    () => providers.flatMap((provider) => (
      Array.isArray(provider?.tracks)
        ? provider.tracks
          .filter((track) => track.is_active !== false || track.id === form.providerTrackId)
          .map((track) => ({ ...track, provider }))
        : []
    )),
    [providers, form.providerTrackId],
  );

  const trackGroups = useMemo(() => {
    const { own, others } = splitTracksByProvider(availableTracks, medicalProvider);
    return [
      { label: 'הקופה של התלמיד/ה', tracks: own },
      { label: own.length ? 'קופות אחרות' : '', tracks: others },
    ].filter((group) => group.tracks.length);
  }, [availableTracks, medicalProvider]);

  const selectedTrack = useMemo(
    () => availableTracks.find((track) => track.id === form.providerTrackId) || null,
    [availableTracks, form.providerTrackId],
  );

  const preview = useMemo(() => buildPreview(form, selectedTrack), [form, selectedTrack]);

  const fetchAuthorizations = useCallback(async () => {
    const payload = await authenticatedFetch('hmo-authorizations', {
      session,
      params: { org_id: activeOrgId, student_id: studentId },
    });
    return Array.isArray(payload?.authorizations) ? payload.authorizations : [];
  }, [activeOrgId, session, studentId]);

  const loadAuthorizations = useCallback(async () => {
    if (!studentId || !activeOrgId) return;
    const isCurrent = latest.begin();
    setLoading(true);
    setLoadError(null);
    try {
      const rows = await fetchAuthorizations();
      if (isCurrent()) setAuthorizations(rows);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load HMO authorizations', error);
      setLoadError(error);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [activeOrgId, fetchAuthorizations, latest, studentId]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  useEffect(() => {
    void loadAuthorizations();
  }, [loadAuthorizations]);

  useEffect(() => {
    if (!sheet) return;
    const draft = buildAuthorizationDraft(form, sheet.openedForm, sheet.version);
    if (draft) writeSheetDraft(sheet.draftKey, draft);
    else clearSheetDraft(sheet.draftKey);
  }, [form, sheet]);

  // Opens the form of a row, or an empty one, with the draft that was left on it.
  function openSheet(row) {
    const openedForm = row ? buildFormFromAuthorization(row) : buildEmptyAuthorizationForm();
    const version = row?.updated_at || '';
    const draftKey = `hmo-authorization:${activeOrgId}:${studentId}:${row?.id || 'new'}`;
    const draftForm = restoreAuthorizationDraft(readSheetDraft(draftKey), openedForm, version);
    setCancelTargetId('');
    setForm(draftForm || openedForm);
    setSheet({ draftKey, openedForm, version, draftRestored: Boolean(draftForm) });
  }

  // Closes the form and forgets its draft: after a save, or when "ביטול" was confirmed.
  function closeSheetWithoutDraft() {
    if (sheet) clearSheetDraft(sheet.draftKey);
    setSheet(null);
  }

  const { requestClose: requestCancel, discardDialog } = useDiscardGuard({
    isDirty: isEdited,
    busy: saving,
    onClose: closeSheetWithoutDraft,
  });

  function deleteDraft() {
    setForm(sheet.openedForm);
    setSheet({ ...sheet, draftRestored: false });
  }

  async function notifyChanged() {
    await loadAuthorizations();
    if (typeof onChanged === 'function') {
      await onChanged();
    }
  }

  async function handleSave() {
    if (!activeOrgId || !studentId || !canMutateBilling) return;
    if (!form.providerTrackId) {
      toast.error('יש לבחור מסלול גורם מממן.');
      return;
    }
    if (Number(form.authorizedLessons || 0) <= 0) {
      toast.error('יש להזין כמות מפגשים מאושרת.');
      return;
    }
    if (!form.validFrom) {
      toast.error(mapAuthorizationErrorMessage('missing_valid_from'));
      return;
    }
    if (preview.blockingReason) {
      toast.error(mapAuthorizationErrorMessage(preview.blockingReason));
      return;
    }

    setSaving(true);
    try {
      await authenticatedFetch('hmo-authorizations', {
        session,
        method: form.id ? 'PUT' : 'POST',
        body: {
          id: form.id || undefined,
          org_id: activeOrgId,
          student_id: studentId,
          provider_id: selectedTrack?.provider?.id || '',
          provider_track_id: form.providerTrackId,
          authorization_reference: form.authorizationReference || null,
          authorized_lessons: Number(form.authorizedLessons),
          covered_customer_charge_amount: authorizationAmountForSave(form.coveredCustomerChargeAmount),
          covered_insurer_claim_amount: authorizationAmountForSave(form.coveredInsurerClaimAmount),
          post_coverage_policy: form.postCoveragePolicy,
          post_coverage_customer_charge_amount: form.postCoveragePolicy === 'explicit_customer_charge'
            ? authorizationAmountForSave(form.postCoverageCustomerChargeAmount)
            : null,
          valid_from: form.validFrom,
          expires_at: form.expiresAt || null,
          reminder_date: form.reminderDate || null,
          status: form.status,
          notes: form.notes || null,
        },
      });

      closeSheetWithoutDraft();
      toast.success(form.id ? 'האישור עודכן, וחיובי השיעורים עודכנו לפיו.' : 'האישור נוצר, וחיובי השיעורים עודכנו לפיו.');
      await notifyChanged();
    } catch (error) {
      console.error('Failed to save HMO authorization', error);
      toast.apiError(error, { action: 'שמירת אישור', fallback: 'שמירת האישור נכשלה.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleCancelAuthorization(id) {
    if (!activeOrgId || !id || !canMutateBilling) return;
    setSaving(true);
    try {
      await authenticatedFetch('hmo-authorizations', {
        session,
        method: 'DELETE',
        body: {
          org_id: activeOrgId,
          id,
        },
      });
      if (sheet && form.id === id) closeSheetWithoutDraft();
      setCancelTargetId('');
      toast.success('האישור בוטל, וחיובי השיעורים עודכנו לפיו.');
      await notifyChanged();
    } catch (error) {
      console.error('Failed to cancel HMO authorization', error);
      toast.apiError(error, { action: 'ביטול אישור', fallback: 'ביטול האישור נכשל.' });
    } finally {
      setSaving(false);
    }
  }

  function handleTrackSelection(value) {
    const nextTrackId = value === '__none__' ? '' : value;
    const nextTrack = availableTracks.find((track) => track.id === nextTrackId) || null;
    setForm((current) => ({
      ...current,
      providerTrackId: nextTrackId,
      // The amounts stay empty: the authorization follows the track unless an amount is typed.
      postCoveragePolicy: current.id
        ? current.postCoveragePolicy
        : (nextTrack?.default_post_coverage_policy || 'service_default'),
    }));
  }

  // An authorization that ended covers the lessons up to its end date, so choosing "הושלם" or
  // "פג תוקף" fills today as the end when none is set or it is still ahead.
  function handleStatusSelection(status) {
    setForm((current) => {
      const today = todayKey();
      const needsEnd = ['completed', 'expired'].includes(status) && !(current.expiresAt && current.expiresAt <= today);
      return { ...current, status, expiresAt: needsEnd ? today : current.expiresAt };
    });
  }

  // The form opens on the row as it is now, not as it was when the page loaded.
  async function handleEditAuthorization(id) {
    setIsOpening(true);
    const isCurrent = latest.begin();
    try {
      const rows = await fetchAuthorizations();
      if (!isCurrent()) return;
      setAuthorizations(rows);
      const row = rows.find((candidate) => candidate.id === id);
      if (row) openSheet(row);
      else toast.error('האישור כבר לא קיים.');
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Failed to load the HMO authorization for edit', error);
      toast.apiError(error, { action: 'פתיחת אישור', fallback: 'טעינת האישור נכשלה. אפשר לנסות שוב.' });
    } finally {
      setIsOpening(false);
      setLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-3xl border border-slate-200 bg-white shadow-sm shadow-slate-200/70 overflow-hidden">
        <div className="border-b border-slate-200 px-5 py-4 sm:px-6">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-slate-950">אישורי גורם מממן</h3>
              <p className="text-sm text-slate-500">האישורים הפעילים והקודמים, עם המכסה והמחירים.</p>
            </div>
            <div className="flex items-center gap-2">
              {(loading || loadingProviders) ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : null}
              {canMutateBilling ? (
                <Button type="button" size="sm" onClick={() => openSheet(null)} disabled={saving} className="gap-2">
                  <Plus className="h-4 w-4" />
                  <span>הוספת אישור</span>
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <div className="p-5 space-y-4 sm:p-6">
          {!loadingProviders && providersError ? (
            <LoadFailedNotice message={providersError} onRetry={loadProviders} className="py-4" />
          ) : null}

          {!loadingProviders && !providersError && availableTracks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-slate-50 p-4 text-sm text-muted-foreground">
              {providersNotice || 'עדיין לא הוגדרו מסלולים של גורם מממן בארגון.'}
            </div>
          ) : null}

          {loadError ? (
            <LoadFailedNotice message="טעינת האישורים נכשלה." error={loadError} onRetry={loadAuthorizations} retrying={loading} />
          ) : (
          <div className="space-y-3">
            {authorizations.map((row) => {
              const serviceName = services.find((service) => service.id === row.service_id)?.service_name
                || services.find((service) => service.id === row.service_id)?.name
                || 'שירות';
              const lessonCountDisplay = getLessonCountDisplay(row);
              const isPendingCancel = cancelTargetId === row.id;
              return (
                <div key={row.id} className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-2">
                      <div>
                        <div className="text-sm font-semibold text-slate-900">{serviceName} • {row.provider?.name || 'גורם מממן'}</div>
                        <div className="mt-1 text-xs text-slate-500">{row.provider_track?.name || 'ללא מסלול גורם מממן'} • {getStatusLabel(row.status, row.expires_at)}</div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Badge variant="secondary" className="bg-white text-slate-700 hover:bg-white">
                          נוצלו: {lessonCountDisplay.consumed}
                        </Badge>
                        <Badge variant="secondary" className="bg-white text-slate-700 hover:bg-white">
                          מתוכננים: {lessonCountDisplay.reserved}
                        </Badge>
                        <Badge variant="secondary" className="border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-50">
                          פנויים לקביעה: {lessonCountDisplay.available}
                        </Badge>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{row.authorization_reference || 'ללא מספר אישור'}</Badge>
                      <Badge variant="outline" className="border-indigo-200 bg-indigo-50 text-indigo-900">
                        {row.authorized_lessons} מפגשים
                      </Badge>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-2 md:grid-cols-2 xl:grid-cols-4 text-sm">
                    <div className="rounded-lg bg-white p-3">
                      <div className="text-xs text-slate-500">לקוח בזמן כיסוי</div>
                      <AuthorizationAmount own={row.covered_customer_charge_amount} track={row.provider_track?.default_customer_charge_amount} />
                    </div>
                    <div className="rounded-lg bg-white p-3">
                      <div className="text-xs text-slate-500">חיוב מול גורם מממן</div>
                      <AuthorizationAmount own={row.covered_insurer_claim_amount} track={row.provider_track?.default_insurer_claim_amount} />
                    </div>
                    <div className="rounded-lg bg-white p-3">
                      <div className="text-xs text-slate-500">אחרי מיצוי זכאות</div>
                      <div className="mt-1 font-semibold text-slate-900">{describePostCoverage(
                        row.post_coverage_policy,
                        effectiveAuthorizationAmount(row.post_coverage_customer_charge_amount, row.provider_track?.default_post_coverage_customer_charge_amount).amount,
                      )}</div>
                    </div>
                    <div className="rounded-lg bg-white p-3">
                      <div className="text-xs text-slate-500">תוקף</div>
                      <div className="mt-1 font-semibold text-slate-900">{formatDate(row.expires_at)}</div>
                    </div>
                  </div>

                  <div className="mt-2 space-y-1 text-xs text-slate-500">
                    <div>תזכורת: {formatDate(row.reminder_date)}</div>
                    <div>שיעורים מתוכננים נספרים במכסה עוד לפני שהתקיימו.</div>
                  </div>

                  {canMutateBilling ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button type="button" size="sm" variant="outline" onClick={() => void handleEditAuthorization(row.id)} disabled={saving || isOpening} className="gap-2">
                        <Pencil className="h-4 w-4" />
                        <span>עריכת האישור</span>
                      </Button>
                      {row.status === 'active' ? (
                        isPendingCancel ? (
                          <>
                            <Button type="button" size="sm" variant="outline" onClick={() => { void handleCancelAuthorization(row.id); }} disabled={saving}>
                              אישור הביטול
                            </Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setCancelTargetId('')} disabled={saving}>
                              חזרה
                            </Button>
                          </>
                        ) : (
                          <Button type="button" size="sm" variant="outline" onClick={() => setCancelTargetId(row.id)} disabled={saving}>
                            ביטול האישור
                          </Button>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}

            {!loading && authorizations.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border bg-slate-50 p-6 text-center text-sm text-muted-foreground">
                אין עדיין אישורים לתלמיד הזה.
              </div>
            ) : null}
          </div>
          )}
        </div>
      </section>

      {canMutateBilling ? (
        <Sheet open={Boolean(sheet)} modal={false} onOpenChange={(next) => { if (!next && !saving) setSheet(null); }}>
          <SheetContent side="left" showOverlay={false} className="w-[92vw] overflow-hidden border-slate-200 p-0 sm:max-w-[520px]">
            {discardDialog}
            <div className="flex h-full flex-col p-6">
              <SheetHeader className="shrink-0 text-start">
                <SheetTitle>{form.id ? 'עריכת אישור גורם מממן' : 'הוספת אישור גורם מממן'}</SheetTitle>
                <SheetDescription>
                  המסלול, המכסה והמחירים. אחרי השמירה חיובי השיעורים מתעדכנים לפיהם.
                </SheetDescription>
              </SheetHeader>
              {sheet?.draftRestored ? (
                <div role="status" className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
                  <span>שוחזרה טיוטה שלא נשמרה.</span>
                  <Button type="button" size="sm" variant="outline" onClick={deleteDraft} disabled={saving}>מחיקת הטיוטה</Button>
                </div>
              ) : null}

              <div className="mt-6 min-h-0 flex-1 space-y-4 overflow-y-auto pe-1">
                <div className="space-y-2">
                  <Label htmlFor="authorization-track" className="text-xs text-slate-600">מסלול גורם מממן</Label>
                  <Select
                    value={form.providerTrackId || '__none__'}
                    onValueChange={handleTrackSelection}
                    disabled={saving}
                  >
                    <SelectTrigger id="authorization-track">
                      <SelectValue placeholder="בחירת מסלול" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">בחירת מסלול</SelectItem>
                      {trackGroups.map((group) => (
                        <SelectGroup key={group.label || 'all'}>
                          {group.label ? <SelectLabel className="ps-2">{group.label}</SelectLabel> : null}
                          {group.tracks.map((track) => (
                            <SelectItem key={track.id} value={track.id}>
                              {track.provider?.name || 'גורם מממן'} • {track.name}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="authorization-reference">מספר אישור</Label>
                    <Input id="authorization-reference" value={form.authorizationReference} onChange={(event) => setForm((current) => ({ ...current, authorizationReference: event.target.value }))} disabled={saving} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="authorized-lessons">כמות מפגשים מאושרת</Label>
                    <Input id="authorized-lessons" type="number" min="0" step="1" value={form.authorizedLessons} onChange={(event) => setForm((current) => ({ ...current, authorizedLessons: event.target.value }))} disabled={saving} />
                  </div>
                </div>

                <p className="text-xs text-muted-foreground">
                  שדה ריק הולך לפי מחיר המסלול בתאריך השיעור. סכום שמוזן כאן שייך רק לאישור הזה.
                </p>
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="covered-customer-charge-amount">חיוב לקוח בזמן כיסוי</Label>
                    <CurrencyInput
                      id="covered-customer-charge-amount"
                      allowZero
                      placeholder={selectedTrack?.default_customer_charge_amount != null ? `לפי המסלול (${formatCurrency(selectedTrack.default_customer_charge_amount)})` : 'לפי המסלול'}
                      value={form.coveredCustomerChargeAmount}
                      onChange={(value) => setForm((current) => ({ ...current, coveredCustomerChargeAmount: value }))}
                      disabled={saving}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="covered-insurer-claim-amount">חיוב מול גורם מממן בזמן כיסוי</Label>
                    <CurrencyInput
                      id="covered-insurer-claim-amount"
                      allowZero
                      placeholder={selectedTrack?.default_insurer_claim_amount != null ? `לפי המסלול (${formatCurrency(selectedTrack.default_insurer_claim_amount)})` : 'לפי המסלול'}
                      value={form.coveredInsurerClaimAmount}
                      onChange={(value) => setForm((current) => ({ ...current, coveredInsurerClaimAmount: value }))}
                      disabled={saving}
                    />
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="authorization-post-coverage" className="text-xs text-slate-600">אחרי מיצוי זכאות</Label>
                    <Select value={form.postCoveragePolicy} onValueChange={(value) => setForm((current) => ({ ...current, postCoveragePolicy: value }))} disabled={saving}>
                      <SelectTrigger id="authorization-post-coverage">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="service_default">מחיר שירות רגיל</SelectItem>
                        <SelectItem value="explicit_customer_charge">מחיר המשך שנקבע כאן</SelectItem>
                        <SelectItem value="manual_block">חסימה להחלטה ידנית</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="post-coverage-customer-charge">מחיר המשך ללקוח</Label>
                    <CurrencyInput
                      id="post-coverage-customer-charge"
                      allowZero
                      placeholder={selectedTrack?.default_post_coverage_customer_charge_amount != null ? `לפי המסלול (${formatCurrency(selectedTrack.default_post_coverage_customer_charge_amount)})` : 'לפי המסלול'}
                      value={form.postCoverageCustomerChargeAmount}
                      onChange={(value) => setForm((current) => ({ ...current, postCoverageCustomerChargeAmount: value }))}
                      disabled={saving || form.postCoveragePolicy !== 'explicit_customer_charge'}
                    />
                  </div>
                </div>

                <section className={`rounded-2xl border px-4 py-3 text-sm ${preview.blockingReason ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-slate-50'}`}>
                  <div className="text-xs font-medium text-slate-700">תצוגה מקדימה לכל שיעור</div>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2">
                    <div className="rounded-lg bg-white px-3 py-2">
                      <div className="text-xs text-slate-500">תלמיד בזמן כיסוי</div>
                      <div className="mt-1 font-semibold text-slate-900">{formatCurrency(preview.coveredCustomerAmount)}</div>
                    </div>
                    <div className="rounded-lg bg-white px-3 py-2">
                      <div className="text-xs text-slate-500">חיוב מול גורם מממן</div>
                      <div className="mt-1 font-semibold text-slate-900">{formatCurrency(preview.coveredInsurerAmount)}</div>
                    </div>
                  </div>
                  <p className={`mt-3 text-xs ${preview.blockingReason ? 'text-amber-700' : 'text-slate-600'}`}>
                    {preview.postCoveragePolicy === 'service_default'
                      ? 'אחרי מיצוי הזכאות, השיעור הבא יחויב במחיר השירות הרגיל.'
                      : preview.postCoveragePolicy === 'explicit_customer_charge'
                        ? `אחרי מיצוי הזכאות, השיעור הבא יחויב ב-${formatCurrency(preview.postCoverageCustomerAmount)}.`
                        : 'אחרי מיצוי הזכאות, החיוב ימתין להחלטה ידנית.'}
                  </p>
                  {preview.blockingReason ? (
                    <p className="mt-1 text-xs text-amber-700">{mapAuthorizationErrorMessage(preview.blockingReason)}</p>
                  ) : null}
                </section>

                <div className="grid gap-3 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="valid-from">בתוקף מ-</Label>
                    <Input id="valid-from" type="date" required value={form.validFrom} onChange={(event) => setForm((current) => ({ ...current, validFrom: event.target.value }))} disabled={saving} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="expires-at">בתוקף עד</Label>
                    <Input id="expires-at" type="date" value={form.expiresAt} onChange={(event) => setForm((current) => ({ ...current, expiresAt: event.target.value }))} disabled={saving} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="reminder-date">תזכורת פעולה</Label>
                    <Input id="reminder-date" type="date" value={form.reminderDate} onChange={(event) => setForm((current) => ({ ...current, reminderDate: event.target.value }))} disabled={saving} />
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="authorization-status" className="text-xs text-slate-600">סטטוס</Label>
                    <Select value={form.status} onValueChange={handleStatusSelection} disabled={saving}>
                      <SelectTrigger id="authorization-status">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="active">פעיל</SelectItem>
                        <SelectItem value="completed">הושלם</SelectItem>
                        <SelectItem value="expired">פג תוקף</SelectItem>
                        <SelectItem value="cancelled">בוטל</SelectItem>
                      </SelectContent>
                    </Select>
                    {['completed', 'expired'].includes(form.status) ? (
                      <p className="text-xs text-slate-500">שיעורים עד תאריך הסיום נשארים בכיסוי.</p>
                    ) : null}
                    {form.status === 'cancelled' ? (
                      <p className="text-xs text-amber-700">ביטול מסיר את הכיסוי גם משיעורים שכבר התקיימו.</p>
                    ) : null}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="authorization-notes">הערות</Label>
                    <Input id="authorization-notes" value={form.notes} onChange={(event) => setForm((current) => ({ ...current, notes: event.target.value }))} disabled={saving} />
                  </div>
                </div>
              </div>

              <div className="mt-5 flex flex-col-reverse gap-2 border-t border-slate-200 pt-4 sm:flex-row sm:justify-start">
                <Button type="button" variant="outline" onClick={requestCancel} disabled={saving}>
                  ביטול
                </Button>
                <Button type="button" onClick={handleSave} disabled={saving}>
                  {saving ? <Loader2 className="me-2 h-4 w-4 animate-spin" /> : null}
                  {form.id ? 'עדכון האישור' : 'יצירת האישור'}
                </Button>
              </div>
            </div>
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  );
}
