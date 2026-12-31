import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Pencil, Trash2, FileText, Sparkles, Loader2, X } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import PageLayout from '@/components/ui/PageLayout.jsx';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SelectField, TextField } from '@/components/ui/forms-ui';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useOrg } from '@/org/OrgContext.jsx';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { normalizeMembershipRole, isAdminRole } from '@/features/students/utils/endpoints.js';
import { formatCurrency, toAgorot } from '@/lib/currency.js';
import { formatDateKey } from '@/lib/date-key-format.js';
import DatedSettingFields from '@/features/settings/components/DatedSettingFields.jsx';
import { toast } from '@/lib/toast.jsx';
import { rebaseForm, sameValue } from '@/lib/changed-fields.js';
import ErrorMessageText from '@/components/ui/ErrorMessageText.jsx';
import LoadFailedNotice from '@/components/ui/LoadFailedNotice.jsx';
import { useDiscardGuard } from '@/hooks/useDiscardGuard.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import DisableServiceDialog from '@/features/services/components/DisableServiceDialog.jsx';
import {
  buildServiceForm,
  PAYMENT_MODEL_LABEL,
  PAYMENT_MODEL_OPTIONS,
  paymentModelLabel,
  serviceFormChanges,
  serviceFormToBody,
} from '@/features/services/lib/service-form.js';
import {
  buildSharedBlockMap,
  getQuestionsInOrder,
  resolveSchemaWithSharedBlocks,
} from '@/features/forms/lib/form-schema.js';
import {
  buildDefaultReportFormSchema,
  DEFAULT_REPORT_FORM_DESCRIPTION,
  DEFAULT_REPORT_FORM_NAME,
} from '@/features/sessions/config/default-report-form.js';

import { useSessionReportsEnabled } from '@/features/sessions/config/session-reports-permission.js';
import { isServiceDuration } from '@/lib/service-duration.js';

const NO_REPORT_FORM_VALUE = '__none__';
const PREANSWERABLE_TYPES = new Set(['short_text', 'long_text']);

const ENFORCEMENT_OPTIONS = [
  { value: 'warn', label: 'אזהרה בלבד' },
  { value: 'block', label: 'חסימת יצירת שיעורים' },
];

const EMPTY_NEW_REQUIRED_FORM = { label: '', formId: '', enforcement: 'warn', allowResubmit: true };

export default function ServicesPage() {
  const { activeOrg, activeOrgId, orgSettings } = useOrg();
  const { session } = useSupabase();

  const membershipRole = normalizeMembershipRole(activeOrg?.membership?.role || null);
  const isAdmin = isAdminRole(membershipRole);

  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [formError, setFormError] = useState(null);
  const [formConflict, setFormConflict] = useState(false);
  // The service that is about to be disabled and what does it, while the user is asked.
  const [disabling, setDisabling] = useState(null);
  // The service the edit form was opened with, and the form as it opened.
  const [editedService, setEditedService] = useState(null);
  const [openedForm, setOpenedForm] = useState(() => buildServiceForm());
  const [requiredFormsError, setRequiredFormsError] = useState(null);
  const [reportFormsError, setReportFormsError] = useState(null);
  const [questionsError, setQuestionsError] = useState(null);
  const latestServices = useLatestRequest();
  const [dialogOpen, setDialogOpen] = useState(false);
  // "עריכה" of a service's own page opens the form here (?edit=<id>), and closing it goes back there.
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const editId = searchParams.get('edit') || '';
  const openedEditRef = useRef('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [toggleId, setToggleId] = useState('');
  const [formValues, setFormValues] = useState(() => buildServiceForm());
  const [touched, setTouched] = useState({});
  const [availableRequiredForms, setAvailableRequiredForms] = useState([]);
  const [addingRequiredForm, setAddingRequiredForm] = useState(false);
  const [newRequiredFormEntry, setNewRequiredFormEntry] = useState(EMPTY_NEW_REQUIRED_FORM);
  const [editingRFIndex, setEditingRFIndex] = useState(null);
  const [editRFEntry, setEditRFEntry] = useState(EMPTY_NEW_REQUIRED_FORM);
  const [availableReportForms, setAvailableReportForms] = useState([]);
  const [loadingReportForms, setLoadingReportForms] = useState(false);
  const [creatingDefaultReportForm, setCreatingDefaultReportForm] = useState(false);
  const [reportFormQuestions, setReportFormQuestions] = useState([]);
  const [loadingReportFormQuestions, setLoadingReportFormQuestions] = useState(false);
  const [newPreanswerDrafts, setNewPreanswerDrafts] = useState({});
  // The preconfigured-answers editor lives in its own modal so the service form
  // stays uncluttered; this only opens it.
  const [preanswersDialogOpen, setPreanswersDialogOpen] = useState(false);

  // Gated specifically by session_form_preanswers_enabled (not the broader
  // session_reports_enabled) — see Phase 4 in docs/plans/session-reports/
  // session-reports.md.
  const preanswersFeatureEnabled = orgSettings?.permissions?.session_form_preanswers_enabled === true;
  // The report form section shows only where the org can document lessons; with the feature off a
  // saved service keeps the report form it has.
  const sessionReportsEnabled = useSessionReportsEnabled();
  const preanswersCap = Number.isFinite(Number(orgSettings?.permissions?.session_form_preanswers_cap))
    && Number(orgSettings.permissions.session_form_preanswers_cap) > 0
    ? Number(orgSettings.permissions.session_form_preanswers_cap)
    : 50;
  const preanswersCount = Object.values(formValues.reportPreanswers || {})
    .reduce((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0);

  const canFetch = Boolean(session && activeOrgId);

  const loadServices = useCallback(async () => {
    if (!canFetch) {
      return;
    }

    const isCurrent = latestServices.begin();
    setLoading(true);
    try {
      const payload = await authenticatedFetch('services', {
        session,
        params: { org_id: activeOrgId },
      });
      if (!isCurrent()) return;
      setServices(Array.isArray(payload) ? payload : []);
      setLoadError(null);
    } catch (err) {
      if (!isCurrent()) return;
      setServices([]);
      setLoadError(err);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [canFetch, session, activeOrgId, latestServices]);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  const loadAvailableRequiredForms = useCallback(async () => {
    if (!canFetch) return;
    try {
      const payload = await authenticatedFetch('forms', {
        session,
        params: { org_id: activeOrgId, form_usage: 'required_form', is_active: true },
      });
      setAvailableRequiredForms(Array.isArray(payload) ? payload : []);
      setRequiredFormsError(null);
    } catch (err) {
      setAvailableRequiredForms([]);
      setRequiredFormsError(err);
    }
  }, [canFetch, session, activeOrgId]);

  const loadAvailableReportForms = useCallback(async () => {
    if (!canFetch) return;
    setLoadingReportForms(true);
    try {
      const payload = await authenticatedFetch('forms', {
        session,
        params: {
          org_id: activeOrgId,
          form_usage: 'session_report',
          is_active: true,
          selection_mode: 'delivery',
        },
      });
      const rows = Array.isArray(payload) ? payload : [];
      // Only published forms can back a live report drawer (see api/session-reports
      // POST: report_form_not_published). Draft session_report forms still show in
      // the main Forms list, but shouldn't be selectable here.
      setAvailableReportForms(rows.filter((form) => form?.is_published === true));
      setReportFormsError(null);
    } catch (err) {
      setAvailableReportForms([]);
      setReportFormsError(err);
    } finally {
      setLoadingReportForms(false);
    }
  }, [canFetch, session, activeOrgId]);

  const loadReportFormQuestions = useCallback(async (formId) => {
    if (!canFetch || !formId) {
      setReportFormQuestions([]);
      return;
    }
    setLoadingReportFormQuestions(true);
    try {
      const payload = await authenticatedFetch(`forms/${formId}`, {
        session,
        params: { org_id: activeOrgId },
      });
      const publishedSchema = payload?.metadata?.published_form_schema;
      const resolvedPublishedSchema = publishedSchema
        ? resolveSchemaWithSharedBlocks(publishedSchema, buildSharedBlockMap(payload?.shared_blocks || []))
        : null;
      const questions = resolvedPublishedSchema
        ? getQuestionsInOrder(resolvedPublishedSchema).filter((q) => PREANSWERABLE_TYPES.has(q.type))
        : [];
      setReportFormQuestions(questions);
      setQuestionsError(null);
    } catch (err) {
      setReportFormQuestions([]);
      setQuestionsError(err);
    } finally {
      setLoadingReportFormQuestions(false);
    }
  }, [canFetch, session, activeOrgId]);

  const openForm = useCallback((service) => {
    const form = buildServiceForm(service);
    setEditedService(service);
    setOpenedForm(form);
    setFormValues(form);
    setFormError(null);
    setFormConflict(false);
  }, []);

  const { requestClose, discardDialog } = useDiscardGuard({
    isDirty: dialogOpen && !sameValue(openedForm, formValues),
    busy: isSubmitting,
    onClose: () => setDialogOpen(false),
  });

  const openCreateDialog = useCallback(() => {
    openForm(null);
    setTouched({});
    setAddingRequiredForm(false);
    setNewRequiredFormEntry(EMPTY_NEW_REQUIRED_FORM);
    setEditingRFIndex(null);
    setEditRFEntry(EMPTY_NEW_REQUIRED_FORM);
    setNewPreanswerDrafts({});
    setReportFormQuestions([]);
    setPreanswersDialogOpen(false);
    setDialogOpen(true);
    void loadAvailableRequiredForms();
    void loadAvailableReportForms();
  }, [loadAvailableRequiredForms, loadAvailableReportForms, openForm]);

  const openEditDialog = (service) => {
    openForm(service);
    setTouched({});
    setAddingRequiredForm(false);
    setNewRequiredFormEntry(EMPTY_NEW_REQUIRED_FORM);
    setEditingRFIndex(null);
    setEditRFEntry(EMPTY_NEW_REQUIRED_FORM);
    setNewPreanswerDrafts({});
    setPreanswersDialogOpen(false);
    setDialogOpen(true);
    void loadAvailableRequiredForms();
    void loadAvailableReportForms();
    void loadReportFormQuestions(service?.report_form_id || '');
  };

  useEffect(() => {
    const target = editId && !openedEditRef.current ? services.find((service) => service.id === editId) : null;
    if (target) {
      openedEditRef.current = editId;
      openEditDialog(target);
    } else if (openedEditRef.current && !dialogOpen) {
      navigate(`/services/${openedEditRef.current}`, { replace: true });
    }
    // Follows the opening and closing of the dialog only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen, editId, services]);

  useEffect(() => {
    if (!dialogOpen) return;
    void loadReportFormQuestions(formValues.reportFormId);
    // Only re-run when the selected report form actually changes while the
    // dialog is open (e.g. via the picker or the "create default form" button).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen, formValues.reportFormId]);

  const handleChange = (event) => {
    const { name, value } = event.target;
    setFormValues((prev) => ({ ...prev, [name]: value }));
  };

  const handleBlur = (event) => {
    const { name } = event.target;
    setTouched((prev) => ({ ...prev, [name]: true }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    const nextTouched = {
      name: true,
      durationMinutes: true,
      defaultCustomerChargeAmount: true,
    };
    setTouched(nextTouched);

    if (!formValues.name.trim()) {
      return;
    }

    // A required form that was chosen but not added would be lost by the save.
    if (addingRequiredForm && (newRequiredFormEntry.formId || newRequiredFormEntry.label.trim())) {
      setFormError(null);
      toast.error('טופס החובה שנבחר עוד לא נוסף. יש ללחוץ "הוספה" או "ביטול" ואז לשמור.');
      return;
    }

    const durationNumber = formValues.durationMinutes === '' ? null : Number(formValues.durationMinutes);
    if (durationNumber !== null && !isServiceDuration(durationNumber)) {
      return;
    }
    const defaultCustomerChargeAmount = formValues.defaultCustomerChargeAmount === '' ? null : toAgorot(formValues.defaultCustomerChargeAmount);
    if (formValues.defaultCustomerChargeAmount !== '' && (!Number.isFinite(defaultCustomerChargeAmount) || defaultCustomerChargeAmount < 0)) {
      return;
    }

    if (formValues.id && editedService?.is_active !== false && !formValues.isActive) {
      setDisabling({ service: editedService, run: saveForm });
      return;
    }
    await saveForm();
  };

  const saveForm = async () => {
    setIsSubmitting(true);
    setFormError(null);
    setFormConflict(false);

    try {
      if (formValues.id) {
        const { changes, expected, isEmpty } = serviceFormChanges(formValues, editedService);
        if (!isEmpty) {
          await authenticatedFetch(`services/${formValues.id}`, {
            method: 'PUT',
            session,
            body: { org_id: activeOrgId, ...changes, expected },
          });
        }
      } else {
        await authenticatedFetch('services', {
          method: 'POST',
          session,
          body: { org_id: activeOrgId, ...serviceFormToBody(formValues) },
        });
      }
      setDialogOpen(false);
      toast.success('השירות נשמר.');
      await loadServices();
    } catch (err) {
      const current = err?.data?.message === 'record_changed' ? err.data.current : null;
      if (current) {
        // What was typed stays; every other field takes the current value, so the next save changes
        // only what was typed.
        const currentForm = buildServiceForm(current);
        setFormValues((form) => rebaseForm(openedForm, form, currentForm));
        setOpenedForm(currentForm);
        setEditedService(current);
        setFormConflict(true);
        void loadServices();
      } else {
        setFormError(err);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateDefaultReportForm = async () => {
    setCreatingDefaultReportForm(true);
    try {
      const created = await authenticatedFetch('forms', {
        session,
        method: 'POST',
        body: {
          org_id: activeOrgId,
          name: DEFAULT_REPORT_FORM_NAME,
          description: DEFAULT_REPORT_FORM_DESCRIPTION,
          form_usage: 'session_report',
          form_schema: buildDefaultReportFormSchema(),
        },
      });
      if (!created?.id) {
        throw new Error('missing_form_id');
      }
      // Publish immediately so it's usable right away — the picker only
      // lists published session_report forms (report drawer requires a
      // published form, see api/session-reports POST).
      const published = await authenticatedFetch(`forms/${created.id}`, {
        session,
        method: 'PUT',
        body: {
          org_id: activeOrgId,
          form_schema: created.form_schema,
          action: 'publish',
          publish: true,
        },
      });
      toast.success('טופס הדיווח נוצר ופורסם.');
      await loadAvailableReportForms();
      setFormValues((prev) => ({ ...prev, reportFormId: published?.id || created.id }));
    } catch (err) {
      toast.apiError(err, { fallback: 'יצירת טופס הדיווח נכשלה.' });
    } finally {
      setCreatingDefaultReportForm(false);
    }
  };

  const handleAddPreanswer = (questionId) => {
    const draft = (newPreanswerDrafts[questionId] || '').trim();
    if (!draft) return;
    setFormValues((prev) => {
      const existing = Array.isArray(prev.reportPreanswers[questionId]) ? prev.reportPreanswers[questionId] : [];
      if (existing.includes(draft)) return prev;
      if (existing.length >= preanswersCap) {
        toast.error(`ניתן לשמור עד ${preanswersCap} תשובות מוכנות לכל שדה.`);
        return prev;
      }
      return {
        ...prev,
        reportPreanswers: {
          ...prev.reportPreanswers,
          [questionId]: [...existing, draft],
        },
      };
    });
    setNewPreanswerDrafts((prev) => ({ ...prev, [questionId]: '' }));
  };

  const handleRemovePreanswer = (questionId, value) => {
    setFormValues((prev) => {
      const existing = Array.isArray(prev.reportPreanswers[questionId]) ? prev.reportPreanswers[questionId] : [];
      return {
        ...prev,
        reportPreanswers: {
          ...prev.reportPreanswers,
          [questionId]: existing.filter((entry) => entry !== value),
        },
      };
    });
  };

  const nameError = touched.name && !formValues.name.trim() ? 'יש להזין שם שירות.' : '';
  const durationError = touched.durationMinutes && formValues.durationMinutes !== '' && !isServiceDuration(Number(formValues.durationMinutes))
    ? 'יש להזין משך בדקות שלמות, עד 24 שעות.'
    : '';
  const editedPrice = formValues.defaultCustomerChargeAmount === '' ? null : toAgorot(formValues.defaultCustomerChargeAmount);
  const priceChanged = Boolean(formValues.id) && editedPrice !== formValues.currentPrice;
  const servicePriceVersions = useMemo(
    () => formValues.priceVersions.map((version) => ({
      effective_date: version.effective_date,
      settings_value: version.amount,
      notes: version.notes,
      created_at: version.created_at,
    })),
    [formValues.priceVersions],
  );
  const defaultCustomerChargeAmountError = touched.defaultCustomerChargeAmount
    && formValues.defaultCustomerChargeAmount !== ''
    && (!Number.isFinite(Number(formValues.defaultCustomerChargeAmount)) || Number(formValues.defaultCustomerChargeAmount) < 0)
    ? 'יש להזין מחיר תקין.'
    : '';

  const handleToggleActive = async (service) => {
    if (!service?.id) return;
    setToggleId(service.id);
    try {
      await authenticatedFetch(`services/${service.id}`, {
        method: 'PUT',
        session,
        body: {
          org_id: activeOrgId,
          is_active: service.is_active === false,
          expected: { is_active: service.is_active },
        },
      });
      await loadServices();
    } catch (err) {
      toast.apiError(err, { fallback: service.is_active === false ? 'הפעלת השירות נכשלה.' : 'השבתת השירות נכשלה.' });
      if (err?.data?.message === 'record_changed') await loadServices();
    } finally {
      setToggleId('');
    }
  };

  const pageActions = useMemo(() => {
    if (!isAdmin) {
      return null;
    }
    return (
      <Button onClick={openCreateDialog} className="gap-2" size="sm">
        <Plus className="h-4 w-4" />
        הוספת שירות
      </Button>
    );
  }, [isAdmin, openCreateDialog]);

  if (!activeOrgId) {
    return (
      <PageLayout title="שירותים">
        <Card>
          <CardContent className="p-4 text-sm text-neutral-600">
            בחרו ארגון כדי לנהל שירותים.
          </CardContent>
        </Card>
      </PageLayout>
    );
  }

  if (!isAdmin) {
    return (
      <PageLayout title="שירותים">
        <Card>
          <CardContent className="p-4 text-sm text-neutral-600">
            אין הרשאה לניהול השירותים.
          </CardContent>
        </Card>
      </PageLayout>
    );
  }

  return (
    <PageLayout title="שירותים" description="ניהול שירותים זמינים במערכת" actions={pageActions}>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">רשימת שירותים</CardTitle>
        </CardHeader>
        <CardContent>
          {loading && services.length === 0 ? (
            <div role="status" className="text-sm text-neutral-500">טוענים את השירותים...</div>
          ) : loadError ? (
            <LoadFailedNotice message="לא הצלחנו לטעון את השירותים." error={loadError} onRetry={loadServices} />
          ) : services.length === 0 ? (
            <div className="text-sm text-neutral-500">לא נמצאו שירותים.</div>
          ) : (
            <div className="overflow-x-auto">
              <Table className="max-sm:[&_td]:px-2 max-sm:[&_th]:px-2">
                <TableHeader>
                  <TableRow>
                    <TableHead>שם</TableHead>
                    <TableHead className="hidden sm:table-cell">משך</TableHead>
                    <TableHead className="hidden sm:table-cell">{PAYMENT_MODEL_LABEL}</TableHead>
                    <TableHead>מחיר לשיעור</TableHead>
                    <TableHead className="hidden sm:table-cell">צבע</TableHead>
                    <TableHead className="hidden sm:table-cell">סטטוס</TableHead>
                    <TableHead>פעולות</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {services.map((service) => (
                    <TableRow key={service.id}>
                      <TableCell className="font-medium">
                        <Link to={`/services/${service.id}`} className="text-primary hover:underline max-sm:inline-flex max-sm:min-h-10 max-sm:items-center">
                          {service.name}
                        </Link>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        {service.duration_minutes ? `${service.duration_minutes} דק׳` : '—'}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">{paymentModelLabel(service.payment_model)}</TableCell>
                      <TableCell>
                        {service.default_customer_charge_amount == null ? '—' : formatCurrency(service.default_customer_charge_amount)}
                        {service.price_next_on ? (
                          <div className="text-xs text-muted-foreground">{formatCurrency(service.price_next)} מ-{formatDateKey(service.price_next_on)}</div>
                        ) : null}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        {service.color ? (
                          <span className="block h-4 w-4 rounded-full border" style={{ backgroundColor: service.color }} />
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        {service.is_active === false ? 'מושבת' : 'פעיל'}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`עריכת השירות ${service.name}`}
                          onClick={() => openEditDialog(service)}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="sm:ms-2"
                          onClick={() => (service.is_active === false
                            ? handleToggleActive(service)
                            : setDisabling({ service, run: () => handleToggleActive(service) }))}
                          disabled={toggleId === service.id}
                        >
                          {service.is_active === false ? 'הפעלה' : 'השבתה'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={dialogOpen} onOpenChange={(open) => { if (!open) requestClose(); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{formValues.id ? 'עריכת שירות' : 'שירות חדש'}</DialogTitle>
            <DialogDescription>
              {formValues.id ? 'שינוי מחיר נכנס לתוקף מהתאריך שנבחר.' : 'השירות יופיע ביומן מיד אחרי השמירה.'}
            </DialogDescription>
          </DialogHeader>


          <form onSubmit={handleSubmit} className="space-y-4">
            <TextField
              id="service-name"
              name="name"
              label="שם השירות"
              value={formValues.name}
              onChange={handleChange}
              onBlur={handleBlur}
              required
              disabled={isSubmitting}
              error={nameError}
            />

            <TextField
              id="service-duration"
              name="durationMinutes"
              label="משך (דקות)"
              type="number"
              min="15"
              step="5"
              value={formValues.durationMinutes}
              onChange={handleChange}
              onBlur={handleBlur}
              disabled={isSubmitting}
              error={durationError}
              description="אופציונלי"
            />

            <SelectField
              id="service-payment-model"
              label={PAYMENT_MODEL_LABEL}
              value={formValues.paymentModel}
              onChange={(value) => setFormValues((prev) => ({ ...prev, paymentModel: value }))}
              options={PAYMENT_MODEL_OPTIONS}
              placeholder="איך מחושב השכר על שיעור"
              disabled={isSubmitting}
              description="אופציונלי"
            />

            <TextField
              id="service-default-customer-charge"
              name="defaultCustomerChargeAmount"
              label="מחיר לשיעור"
              type="number"
              min="0"
              step="0.01"
              value={formValues.defaultCustomerChargeAmount}
              onChange={handleChange}
              onBlur={handleBlur}
              disabled={isSubmitting}
              error={defaultCustomerChargeAmountError}
              description="המחיר של שיעור פרטי, כשללקוח אין מחיר אישי."
            />
            {formValues.id && (priceChanged || formValues.priceVersions.length > 1) ? (
              <DatedSettingFields
                idPrefix="service-price"
                effectiveDate={formValues.priceEffectiveDate}
                onEffectiveDateChange={(value) => setFormValues((prev) => ({ ...prev, priceEffectiveDate: value }))}
                versions={servicePriceVersions}
                describeVersion={(version) => formatCurrency(version.settings_value)}
                changed={priceChanged}
                pastDateWarning="המחיר יחול על שיעורים שכבר היו מהתאריך הזה, והחיוב שלהם יחושב לפיו."
                historyLabel="היסטוריית מחירים"
                disabled={isSubmitting}
              />
            ) : null}

            <TextField
              id="service-color"
              name="color"
              label="צבע"
              type="color"
              value={formValues.color}
              onChange={handleChange}
              disabled={isSubmitting}
              description="אופציונלי"
            />

            {/* Required Forms Section */}
            <div className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">טפסי חובה</span>
                {!addingRequiredForm && editingRFIndex === null && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1 text-xs"
                    onClick={() => setAddingRequiredForm(true)}
                    disabled={isSubmitting}
                  >
                    <Plus className="h-3 w-3" />
                    הוספת טופס חובה
                  </Button>
                )}
              </div>

              {requiredFormsError ? (
                <LoadFailedNotice className="py-3" message="לא הצלחנו לטעון את רשימת הטפסים." error={requiredFormsError} onRetry={loadAvailableRequiredForms} />
              ) : null}
              {formValues.requiredForms.length === 0 && !addingRequiredForm && (
                <p className="text-xs text-neutral-500">אין טפסי חובה מוגדרים לשירות זה.</p>
              )}

              {formValues.requiredForms.map((rf, index) => {
                const formName = availableRequiredForms.find((f) => f.id === rf.form_id)?.name || (requiredFormsError ? 'שם הטופס לא נטען' : 'טופס לא זמין');
                const isEditing = editingRFIndex === index;
                return (
                  <div key={index}>
                    <div className="flex items-center justify-between rounded-md border border-border bg-muted/10 px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{rf.label}</span>
                        <span className="block truncate text-xs text-neutral-500">{formName}</span>
                        <div className="mt-1 flex flex-wrap gap-1">
                          <Badge variant={rf.enforcement === 'block' ? 'destructive' : 'secondary'} className="text-xs">
                            {rf.enforcement === 'block' ? 'חסימה' : 'אזהרה'}
                          </Badge>
                          {rf.allow_resubmit && (
                            <Badge variant="outline" className="text-xs">הגשה חוזרת אפשרית</Badge>
                          )}
                        </div>
                      </div>
                      <div className="ms-2 flex shrink-0 gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`עריכת טופס החובה ${rf.label}`}
                          onClick={() => {
                            setEditingRFIndex(index);
                            setEditRFEntry({
                              label: rf.label,
                              formId: rf.form_id,
                              enforcement: rf.enforcement,
                              allowResubmit: rf.allow_resubmit,
                            });
                            setAddingRequiredForm(false);
                          }}
                          disabled={isSubmitting}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`הסרת טופס החובה ${rf.label}`}
                          className="text-destructive hover:text-destructive"
                          onClick={() => {
                            setFormValues((prev) => ({
                              ...prev,
                              requiredForms: prev.requiredForms.filter((_, i) => i !== index),
                            }));
                            if (editingRFIndex === index) setEditingRFIndex(null);
                          }}
                          disabled={isSubmitting}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                    {isEditing && (
                      <div className="mt-1 space-y-3 rounded-md border border-dashed border-primary/40 p-3">
                        <TextField
                          id={`edit-rf-label-${index}`}
                          label="תווית"
                          value={editRFEntry.label}
                          onChange={(e) => setEditRFEntry((prev) => ({ ...prev, label: e.target.value }))}
                          disabled={isSubmitting}
                        />
                        <SelectField
                          id={`edit-rf-form-${index}`}
                          label="טופס"
                          value={editRFEntry.formId}
                          onChange={(value) => setEditRFEntry((prev) => ({ ...prev, formId: value }))}
                          options={availableRequiredForms.map((f) => ({ value: f.id, label: f.name }))}
                          placeholder="בחירת טופס"
                          disabled={isSubmitting}
                        />
                        <SelectField
                          id={`edit-rf-enforcement-${index}`}
                          label="אכיפה"
                          value={editRFEntry.enforcement}
                          onChange={(value) => setEditRFEntry((prev) => ({ ...prev, enforcement: value }))}
                          options={ENFORCEMENT_OPTIONS}
                          disabled={isSubmitting}
                        />
                        <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2">
                          <span className="text-sm text-foreground">הגשה חוזרת</span>
                          <Switch
                            aria-label="הגשה חוזרת"
                            checked={editRFEntry.allowResubmit}
                            onCheckedChange={(checked) => setEditRFEntry((prev) => ({ ...prev, allowResubmit: checked }))}
                            disabled={isSubmitting}
                          />
                        </div>
                        <div className="flex justify-end gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingRFIndex(null)}
                            disabled={isSubmitting}
                          >
                            ביטול
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={isSubmitting || !editRFEntry.label.trim() || !editRFEntry.formId}
                            onClick={() => {
                              setFormValues((prev) => {
                                const next = [...prev.requiredForms];
                                next[index] = {
                                  form_id: editRFEntry.formId,
                                  label: editRFEntry.label.trim(),
                                  enforcement: editRFEntry.enforcement,
                                  allow_resubmit: editRFEntry.allowResubmit,
                                };
                                return { ...prev, requiredForms: next };
                              });
                              setEditingRFIndex(null);
                            }}
                          >
                            שמירה
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {addingRequiredForm && (
                <div className="space-y-3 rounded-md border border-dashed border-primary/40 p-3">
                  <TextField
                    id="new-rf-label"
                    label="תווית (למשל: טופס קבלה)"
                    value={newRequiredFormEntry.label}
                    onChange={(e) => setNewRequiredFormEntry((prev) => ({ ...prev, label: e.target.value }))}
                    disabled={isSubmitting}
                  />
                  <SelectField
                    id="new-rf-form"
                    label="טופס"
                    value={newRequiredFormEntry.formId}
                    onChange={(value) => setNewRequiredFormEntry((prev) => ({ ...prev, formId: value }))}
                    options={availableRequiredForms.map((f) => ({ value: f.id, label: f.name }))}
                    placeholder="בחירת טופס"
                    disabled={isSubmitting}
                  />
                  <SelectField
                    id="new-rf-enforcement"
                    label="אכיפה"
                    value={newRequiredFormEntry.enforcement}
                    onChange={(value) => setNewRequiredFormEntry((prev) => ({ ...prev, enforcement: value }))}
                    options={ENFORCEMENT_OPTIONS}
                    disabled={isSubmitting}
                  />
                  <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2">
                    <span className="text-sm text-foreground">הגשה חוזרת</span>
                    <Switch
                      aria-label="הגשה חוזרת"
                      checked={newRequiredFormEntry.allowResubmit}
                      onCheckedChange={(checked) => setNewRequiredFormEntry((prev) => ({ ...prev, allowResubmit: checked }))}
                      disabled={isSubmitting}
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => { setAddingRequiredForm(false); setNewRequiredFormEntry(EMPTY_NEW_REQUIRED_FORM); }}
                      disabled={isSubmitting}
                    >
                      ביטול
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={isSubmitting || !newRequiredFormEntry.label.trim() || !newRequiredFormEntry.formId}
                      onClick={() => {
                        setFormValues((prev) => ({
                          ...prev,
                          requiredForms: [
                            ...prev.requiredForms,
                            {
                              form_id: newRequiredFormEntry.formId,
                              label: newRequiredFormEntry.label.trim(),
                              enforcement: newRequiredFormEntry.enforcement,
                              allow_resubmit: newRequiredFormEntry.allowResubmit,
                            },
                          ],
                        }));
                        setAddingRequiredForm(false);
                        setNewRequiredFormEntry(EMPTY_NEW_REQUIRED_FORM);
                      }}
                    >
                      הוספה
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* Report Form Section */}
            {sessionReportsEnabled ? (
              <div className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-neutral-500" />
                  <span className="text-sm font-medium text-foreground">טופס דיווח</span>
                </div>

                {reportFormsError ? (
                  <LoadFailedNotice className="py-3" message="לא הצלחנו לטעון את טפסי הדיווח." error={reportFormsError} retrying={loadingReportForms} onRetry={loadAvailableReportForms} />
                ) : availableReportForms.length > 0 ? (
                  <SelectField
                    id="service-report-form"
                    label="טופס דיווח"
                    value={formValues.reportFormId || NO_REPORT_FORM_VALUE}
                    onChange={(value) => setFormValues((prev) => ({
                      ...prev,
                      reportFormId: value === NO_REPORT_FORM_VALUE ? '' : value,
                    }))}
                    options={[
                      { value: NO_REPORT_FORM_VALUE, label: 'ללא טופס דיווח' },
                      ...availableReportForms.map((form) => ({ value: form.id, label: form.name })),
                    ]}
                    disabled={isSubmitting || loadingReportForms}
                  />
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-neutral-500">
                      {loadingReportForms
                        ? 'טוענים טפסי דיווח...'
                        : 'אין טפסי דיווח מפורסמים בארגון. אפשר ליצור טופס דיווח ברירת מחדל (זהה לשאלון המקורי) כדי להתחיל.'}
                    </p>
                    {!loadingReportForms && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-2"
                        onClick={handleCreateDefaultReportForm}
                        disabled={isSubmitting || creatingDefaultReportForm}
                      >
                        {creatingDefaultReportForm ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Sparkles className="h-4 w-4" />
                        )}
                        יצירת טופס דיווח ברירת מחדל
                      </Button>
                    )}
                  </div>
                )}

                <p className="text-xs text-neutral-500">
                  ניתן לתעד מפגשים של שירות זה רק אם יוגדר לו טופס דיווח.
                </p>

                {preanswersFeatureEnabled && formValues.reportFormId ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full justify-between gap-2"
                    onClick={() => setPreanswersDialogOpen(true)}
                    disabled={isSubmitting}
                  >
                    <span className="flex items-center gap-2">
                      <Sparkles className="h-4 w-4" />
                      תשובות מוכנות ארגוניות
                    </span>
                    {preanswersCount > 0 ? (
                      <Badge variant="secondary">{preanswersCount}</Badge>
                    ) : null}
                  </Button>
                ) : null}
              </div>
            ) : null}

            {/* Preanswers editor — its own modal (opened from the report-form section)
                to keep the service form uncluttered (Phase 4 — service-universal bank). */}
            <Dialog
              open={preanswersDialogOpen && sessionReportsEnabled && preanswersFeatureEnabled && Boolean(formValues.reportFormId)}
              onOpenChange={setPreanswersDialogOpen}
            >
              <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>תשובות מוכנות ארגוניות</DialogTitle>
                  <DialogDescription>
                    תשובות אלה יוצעו לכל המדריכים בעת מילוי דוח מפגש לשירות זה. השינויים יישמרו עם שמירת השירות.
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-3 rounded-lg border border-border p-3">
                {loadingReportFormQuestions ? (
                  <div className="flex items-center gap-2 text-xs text-neutral-500">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    טוענים את שאלות הטופס...
                  </div>
                ) : questionsError ? (
                  <LoadFailedNotice className="py-3" message="לא הצלחנו לטעון את שאלות הטופס." error={questionsError} onRetry={() => loadReportFormQuestions(formValues.reportFormId)} />
                ) : reportFormQuestions.length === 0 ? (
                  <p className="text-xs text-neutral-500">לטופס הדיווח שנבחר אין שדות טקסט חופשי שניתן להגדיר עבורם תשובות מוכנות.</p>
                ) : (
                  reportFormQuestions.map((question) => {
                    const entries = formValues.reportPreanswers[question.id] || [];
                    return (
                      <div key={question.id} className="space-y-2 rounded-md border border-border bg-muted/10 p-3">
                        <span className="block text-sm font-medium text-foreground">{question.label}</span>
                        {entries.length > 0 ? (
                          <ul className="space-y-1">
                            {entries.map((entry) => (
                              <li key={entry} className="flex items-center justify-between gap-2 rounded-md bg-white px-2 py-1 text-sm">
                                <span className="flex-1 break-words">{entry}</span>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  aria-label={`הסרת התשובה ${entry}`}
                                  className="h-9 w-9 text-destructive hover:text-destructive"
                                  onClick={() => handleRemovePreanswer(question.id, entry)}
                                  disabled={isSubmitting}
                                >
                                  <X className="h-3 w-3" />
                                </Button>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-xs text-neutral-500">אין תשובות מוכנות לשדה זה.</p>
                        )}
                        <div className="flex gap-2">
                          <Input
                            value={newPreanswerDrafts[question.id] || ''}
                            onChange={(e) => setNewPreanswerDrafts((prev) => ({ ...prev, [question.id]: e.target.value }))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddPreanswer(question.id);
                              }
                            }}
                            aria-label={`תשובה מוכנה חדשה: ${question.label}`}
                            placeholder="הוספת תשובה מוכנה"
                            disabled={isSubmitting || entries.length >= preanswersCap}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label="הוספת התשובה"
                            onClick={() => handleAddPreanswer(question.id)}
                            disabled={isSubmitting || entries.length >= preanswersCap || !(newPreanswerDrafts[question.id] || '').trim()}
                          >
                            <Plus className="h-4 w-4" />
                          </Button>
                        </div>
                        {entries.length >= preanswersCap ? (
                          <p className="text-xs text-amber-700">אפשר לשמור עד {preanswersCap} תשובות מוכנות לשדה.</p>
                        ) : null}
                      </div>
                    );
                  })
                )}
                </div>
                <div className="flex justify-end pt-2">
                  <Button type="button" onClick={() => setPreanswersDialogOpen(false)}>
                    סיום
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2">
              <div>
                <span className="block text-sm font-medium text-foreground">שירות פעיל</span>
                <span className="text-xs text-neutral-500">לשירות מושבת אי אפשר לקבוע שיעורים חדשים.</span>
              </div>
              <Switch
                aria-label="שירות פעיל"
                checked={formValues.isActive}
                onCheckedChange={(checked) => setFormValues((prev) => ({ ...prev, isActive: checked }))}
                disabled={isSubmitting}
              />
            </div>

            {formConflict ? (
              <div role="alert" className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                השירות עודכן בינתיים במקום אחר, ולכן השינוי עוד לא נשמר. מה שהוקלד כאן נשאר, ושאר השדות התעדכנו. אפשר לבדוק ולשמור שוב.
              </div>
            ) : null}
            {formError ? (
              <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                <ErrorMessageText error={formError} fallback="שמירת השירות נכשלה." showDetails />
              </div>
            ) : null}
            <div className="flex justify-between gap-2">
              <Button type="button" variant="ghost" onClick={requestClose} disabled={isSubmitting}>
                ביטול
              </Button>
              <Button type="submit" disabled={isSubmitting || creatingDefaultReportForm}>
                {isSubmitting ? 'שומרים...' : 'שמירה'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <DisableServiceDialog
        service={disabling?.service || null}
        orgId={activeOrgId}
        onCancel={() => setDisabling(null)}
        onConfirm={() => {
          setDisabling(null);
          void disabling?.run();
        }}
      />
      {discardDialog}
    </PageLayout>
  );
}
