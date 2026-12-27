import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, Blocks, Loader2, Plus, Save, Trash2 } from 'lucide-react';
import PageLayout from '@/components/ui/PageLayout.jsx';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { toast } from '@/lib/toast.jsx';
import { QUESTION_TYPE_DEFINITIONS, SHARED_BLOCK_TYPES, TEXT_BLOCK_VARIANTS } from '@/features/forms/lib/form-schema.js';
import { normalizeMembershipRole, isAdminOrOffice } from '@/features/students/utils/endpoints.js';
import { resolveUserErrorMessage, publicErrorCode } from '@/lib/error-support.js';
import { setUnsavedChanges } from '@/lib/unsaved-changes.js';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { useLeaveGuard } from '@/hooks/useLeaveGuard.jsx';
import { findWithLayoutFix } from '@/lib/keyboard-layout.js';

function createDraft(blockType = SHARED_BLOCK_TYPES.QUESTION) {
  if (blockType === SHARED_BLOCK_TYPES.TEXT) {
    return {
      id: '',
      block_type: SHARED_BLOCK_TYPES.TEXT,
      name: '',
      content_schema: {
        title: '',
        content: '',
        variant: 'info',
      },
      usage: [],
      usage_count: 0,
      is_active: true,
    };
  }

  return {
    id: '',
    block_type: SHARED_BLOCK_TYPES.QUESTION,
    name: '',
    content_schema: {
      question_type: 'short_text',
      label: '',
      description: '',
      required: false,
      placeholder: '',
      options: [],
    },
    usage: [],
    usage_count: 0,
    is_active: true,
  };
}

function createUnsavedDraftCache() {
  return {
    [SHARED_BLOCK_TYPES.QUESTION]: createDraft(SHARED_BLOCK_TYPES.QUESTION),
    [SHARED_BLOCK_TYPES.TEXT]: createDraft(SHARED_BLOCK_TYPES.TEXT),
  };
}

function blockTypeLabel(blockType) {
  return blockType === SHARED_BLOCK_TYPES.TEXT ? 'טקסט משותף' : 'שאלה משותפת';
}

function usageScopeLabel(scope) {
  if (scope === 'draft_and_published') return 'טיוטה + פורסם';
  if (scope === 'published') return 'פורסם';
  return 'טיוטה';
}

function validateDraft(draft) {
  if (!draft.name?.trim()) return 'יש למלא שם פנימי לבלוק המשותף';
  if (draft.block_type === SHARED_BLOCK_TYPES.TEXT) {
    if (!draft.content_schema?.content?.trim()) return 'יש למלא את טקסט ההסבר';
    return '';
  }

  if (!draft.content_schema?.label?.trim()) return 'יש למלא את טקסט השאלה';
  const questionType = String(draft.content_schema?.question_type || '').trim();
  const options = Array.isArray(draft.content_schema?.options) ? draft.content_schema.options.filter((option) => String(option?.label || '').trim()) : [];
  if (['single_select', 'multi_select'].includes(questionType) && options.length < 2) {
    return 'שאלה משותפת מרשימה צריכה לפחות שתי אפשרויות';
  }
  if (questionType === 'approval' && options.length < 1) {
    return 'שאלת אישור צריכה לפחות אפשרות אחת';
  }
  return '';
}

/** What a save sends of a block: two drafts with the same key have nothing unsaved between them. */
const draftKey = (draft) => JSON.stringify([draft.name || '', draft.content_schema || {}, draft.metadata || {}]);

export default function FormBlocksPage() {
  const navigate = useNavigate();
  const { blockId = '' } = useParams();
  const { session } = useSupabase();
  const { activeOrg, activeOrgId } = useOrg();
  const membershipRole = normalizeMembershipRole(activeOrg?.membership?.role || null);
  const canManage = isAdminOrOffice(membershipRole);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [blocks, setBlocks] = useState([]);
  const [detailFailed, setDetailFailed] = useState(false);
  const [draft, setDraft] = useState(createDraft());
  const [savedDraft, setSavedDraft] = useState(null);
  const [unsavedDraftsByType, setUnsavedDraftsByType] = useState(() => createUnsavedDraftCache());
  const [searchTerm, setSearchTerm] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');

  const canLoad = Boolean(session && activeOrgId && canManage);

  const loadBlocks = useCallback(async () => {
    if (!canLoad) return;
    setLoading(true);
    setError('');
    try {
      const data = await authenticatedFetch('form-blocks', {
        session,
        params: { org_id: activeOrgId, include_inactive: true },
      });
      setBlocks(Array.isArray(data) ? data : []);
    } catch (loadError) {
      console.error('Failed to load form blocks', loadError);
      setError(resolveUserErrorMessage(loadError, 'טעינת הבלוקים המשותפים נכשלה'));
    } finally {
      setLoading(false);
    }
  }, [activeOrgId, canLoad, session]);

  const latestDetail = useLatestRequest();
  const openDraftId = useRef('');
  // Shows a block as it is saved; without one, an empty new block.
  const openDraft = useCallback((block) => {
    const drafts = createUnsavedDraftCache();
    openDraftId.current = block?.id || '';
    setUnsavedDraftsByType(drafts);
    setSavedDraft(block || null);
    setDraft(block || drafts[SHARED_BLOCK_TYPES.QUESTION]);
  }, []);

  const loadBlockDetail = useCallback(async (id) => {
    if (!id || !canLoad) return;
    const isCurrent = latestDetail.begin();
    setDetailFailed(false);
    try {
      const data = await authenticatedFetch(`form-blocks/${id}`, {
        session,
        params: { org_id: activeOrgId },
      });
      if (!isCurrent()) return;
      openDraft(data);
    } catch (loadError) {
      if (!isCurrent()) return;
      setDetailFailed(true);
      console.error('Failed to load form block detail', loadError);
      toast.apiError(loadError, { fallback: 'טעינת פרטי הבלוק נכשלה' });
    }
  }, [activeOrgId, canLoad, latestDetail, openDraft, session]);

  const syncUnsavedDrafts = useCallback((nextDraft) => {
    const sharedName = String(nextDraft?.name || '').trim();
    const sharedMetadata = nextDraft?.metadata || {};
    const sharedActive = nextDraft?.is_active ?? true;
    setUnsavedDraftsByType((prev) => ({
      [SHARED_BLOCK_TYPES.QUESTION]: {
        ...(prev[SHARED_BLOCK_TYPES.QUESTION] || createDraft(SHARED_BLOCK_TYPES.QUESTION)),
        name: sharedName,
        metadata: sharedMetadata,
        is_active: sharedActive,
      },
      [SHARED_BLOCK_TYPES.TEXT]: {
        ...(prev[SHARED_BLOCK_TYPES.TEXT] || createDraft(SHARED_BLOCK_TYPES.TEXT)),
        name: sharedName,
        metadata: sharedMetadata,
        is_active: sharedActive,
      },
      [nextDraft.block_type]: nextDraft,
    }));
  }, []);

  const updateDraft = useCallback((updater) => {
    setDraft((prev) => {
      const nextDraft = typeof updater === 'function' ? updater(prev) : updater;
      if (nextDraft && !nextDraft.id) {
        syncUnsavedDrafts(nextDraft);
      }
      return nextDraft;
    });
  }, [syncUnsavedDrafts]);

  useEffect(() => {
    if (canLoad) {
      void loadBlocks();
    }
  }, [canLoad, loadBlocks]);

  // The address says which block is open. The one just created or saved is already here.
  useEffect(() => {
    latestDetail.cancel();
    if (blockId === openDraftId.current) return;
    if (blockId) void loadBlockDetail(blockId);
    else openDraft(null);
  }, [blockId, latestDetail, loadBlockDetail, openDraft]);

  const opening = Boolean(blockId) && draft.id !== blockId;
  const isDirty = !opening && draftKey(draft) !== draftKey(savedDraft || createDraft(draft.block_type));
  const { confirmLeave, leaveDialog } = useLeaveGuard();
  useEffect(() => {
    setUnsavedChanges('form-blocks', isDirty);
    return () => setUnsavedChanges('form-blocks', false);
  }, [isDirty]);

  const filteredBlocks = useMemo(() => {
    const ofType = blocks.filter((block) => typeFilter === 'all' || block.block_type === typeFilter);
    return findWithLayoutFix(searchTerm.trim().toLowerCase(), (query) => ofType.filter((block) => (
      `${block.name || ''} ${block.content_schema?.label || ''} ${block.content_schema?.title || ''} ${block.content_schema?.content || ''}`
        .toLowerCase()
        .includes(query)
    )));
  }, [blocks, searchTerm, typeFilter]);

  const handleCreate = () => confirmLeave(() => {
    latestDetail.cancel();
    openDraft(null);
    navigate('/forms/shared-blocks');
  });

  const handleChoose = (id) => {
    if (id === blockId || saving) return;
    confirmLeave(() => navigate(`/forms/shared-blocks/${id}`));
  };

  const handleDraftTypeChange = (blockType) => {
    if (draft.id || blockType === draft.block_type) return;
    const sharedName = String(draft.name || unsavedDraftsByType[blockType]?.name || '').trim();
    const nextDraft = {
      ...(unsavedDraftsByType[blockType] || createDraft(blockType)),
      block_type: blockType,
      name: sharedName,
      metadata: draft.metadata || unsavedDraftsByType[blockType]?.metadata || {},
      is_active: true,
    };
    setUnsavedDraftsByType((prev) => ({
      ...prev,
      [draft.block_type]: {
        ...(prev[draft.block_type] || createDraft(draft.block_type)),
        ...draft,
        name: sharedName,
      },
      [blockType]: nextDraft,
    }));
    setDraft(nextDraft);
  };

  const updateContent = (patch) => {
    updateDraft((prev) => ({
      ...prev,
      content_schema: {
        ...prev.content_schema,
        ...patch,
      },
    }));
  };

  const saveDraft = async () => {
    const validationError = validateDraft(draft);
    if (validationError) {
      toast.error(validationError);
      return;
    }

    setSaving(true);
    try {
      const path = draft.id ? `form-blocks/${draft.id}` : 'form-blocks';
      const method = draft.id ? 'PUT' : 'POST';
      const payload = await authenticatedFetch(path, {
        session,
        method,
        body: {
          org_id: activeOrgId,
          name: draft.name,
          block_type: draft.block_type,
          content_schema: draft.content_schema,
          metadata: draft.metadata || {},
        },
      });
      openDraft(payload);
      navigate(`/forms/shared-blocks/${payload.id}`);
      toast.success(draft.id ? 'הבלוק המשותף עודכן' : 'הבלוק המשותף נוצר');
      await loadBlocks();
    } catch (saveError) {
      console.error('Failed to save form block', saveError);
      toast.apiError(saveError, { fallback: 'שמירת הבלוק נכשלה' });
    } finally {
      setSaving(false);
    }
  };

  const deactivateDraft = async () => {
    if (!draft.id) return;
    setSaving(true);
    try {
      const payload = await authenticatedFetch(`form-blocks/${draft.id}`, {
        session,
        method: 'DELETE',
        body: { org_id: activeOrgId },
      });
      openDraft(payload);
      toast.success('הבלוק המשותף הושבת');
      await loadBlocks();
    } catch (deleteError) {
      console.error('Failed to deactivate form block', deleteError);
      if (publicErrorCode(deleteError) === 'shared_block_in_use') {
        toast.error('לא ניתן להשבית בלוק משותף שעדיין נמצא בשימוש בטפסים.');
      } else {
        toast.apiError(deleteError, { fallback: 'השבתת הבלוק נכשלה' });
      }
    } finally {
      setSaving(false);
    }
  };

  const questionOptions = Array.isArray(draft.content_schema?.options) ? draft.content_schema.options : [];
  const blockIsInUse = Number(draft.usage_count || 0) > 0;

  if (!canManage) {
    return (
      <PageLayout
        title="ספריית בלוקים משותפים"
        description="ניהול בלוקים משותפים זמין למנהלים ולמשרד"
        actions={<Button variant="outline" onClick={() => navigate('/forms')}>חזרה לטפסים</Button>}
      >
        <Alert>
          <AlertDescription>הגישה לספריית הבלוקים המשותפים מותרת רק למנהלים ולמשרד.</AlertDescription>
        </Alert>
      </PageLayout>
    );
  }

  return (
    <PageLayout
      title="ספריית בלוקים משותפים"
      description="ניהול שאלות וטקסטים משותפים שמתעדכנים אוטומטית בכל הטפסים המשתמשים בהם"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" className="gap-2" onClick={() => confirmLeave(() => navigate('/forms'))}>
            <ArrowRight className="h-4 w-4" />
            חזרה לטפסים
          </Button>
          <Button className="gap-2" onClick={handleCreate}>
            <Plus className="h-4 w-4" />
            יצירת בלוק משותף
          </Button>
        </div>
      }
    >
      {leaveDialog}
      {error ? (
        <Alert className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[360px_minmax(0,1fr)]">
        <Card className="xl:sticky xl:top-4 xl:h-fit">
          <CardContent className="space-y-3 p-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <Blocks className="h-4 w-4" />
              בלוקים קיימים
            </div>
            <div className="space-y-2">
              <Input aria-label="חיפוש לפי שם או תוכן" value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="חיפוש לפי שם או תוכן" />
              <Select value={typeFilter} onValueChange={setTypeFilter}>
                <SelectTrigger aria-label="סינון לפי סוג בלוק">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל הבלוקים</SelectItem>
                  <SelectItem value={SHARED_BLOCK_TYPES.QUESTION}>שאלות משותפות</SelectItem>
                  <SelectItem value={SHARED_BLOCK_TYPES.TEXT}>טקסטים משותפים</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {loading ? (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                טוענים ספרייה...
              </div>
            ) : null}
            {!loading && filteredBlocks.length === 0 ? (
              <p className="text-sm text-slate-500">{blocks.length === 0 ? 'עדיין לא נוצרו בלוקים משותפים.' : 'לא נמצאו בלוקים התואמים לסינון.'}</p>
            ) : null}
            {!loading ? filteredBlocks.map((block) => (
              <button
                type="button"
                key={block.id}
                onClick={() => handleChoose(block.id)}
                className={`w-full rounded-2xl border px-4 py-3 text-start shadow-sm transition-colors ${
                  blockId === block.id ? 'border-primary bg-primary/5' : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">{block.name}</span>
                  <Badge variant="outline">{blockTypeLabel(block.block_type)}</Badge>
                  {!block.is_active ? <Badge variant="destructive">מושבת</Badge> : null}
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  בשימוש ב-{block.usage_count || 0} טפסים
                </p>
              </button>
            )) : null}
          </CardContent>
        </Card>

        {opening ? (
          <Card>
            <CardContent className="flex items-center gap-2 p-5 text-sm text-slate-500">
              {detailFailed ? (
                <>
                  טעינת פרטי הבלוק נכשלה
                  <Button size="sm" variant="outline" onClick={() => loadBlockDetail(blockId)}>ניסיון נוסף</Button>
                </>
              ) : (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  טוענים בלוק...
                </>
              )}
            </CardContent>
          </Card>
        ) : (
        <Card>
          <CardContent className="space-y-4 p-5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-semibold text-slate-900">
                {draft.id ? draft.name || 'עריכת בלוק משותף' : 'בלוק משותף חדש'}
              </h3>
              <Badge variant="outline">{blockTypeLabel(draft.block_type)}</Badge>
              {draft.id ? <Badge variant="outline">בשימוש ב-{draft.usage_count || 0} טפסים</Badge> : null}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label>שם פנימי</Label>
                <Input aria-label="שם פנימי" value={draft.name || ''} onChange={(event) => updateDraft((prev) => ({ ...prev, name: event.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>סוג בלוק</Label>
                <Select
                  value={draft.block_type}
                  disabled={Boolean(draft.id)}
                  onValueChange={handleDraftTypeChange}
                >
                  <SelectTrigger aria-label="סוג בלוק">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SHARED_BLOCK_TYPES.QUESTION}>שאלה משותפת</SelectItem>
                    <SelectItem value={SHARED_BLOCK_TYPES.TEXT}>טקסט משותף</SelectItem>
                  </SelectContent>
                </Select>
                {!draft.id ? (
                  <p className="text-xs text-slate-500">אפשר לשנות את סוג הבלוק עד השמירה הראשונה.</p>
                ) : (
                  <p className="text-xs text-slate-500">אחרי יצירה סוג הבלוק נשאר קבוע כדי לשמור על עקביות בכל הטפסים שמשתמשים בו.</p>
                )}
              </div>
            </div>

            {draft.block_type === SHARED_BLOCK_TYPES.TEXT ? (
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>כותרת</Label>
                  <Input aria-label="כותרת" value={draft.content_schema?.title || ''} onChange={(event) => updateContent({ title: event.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label>טקסט הסבר</Label>
                  <Textarea aria-label="טקסט הסבר" rows={6} value={draft.content_schema?.content || ''} onChange={(event) => updateContent({ content: event.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label>סגנון</Label>
                  <Select value={draft.content_schema?.variant || 'info'} onValueChange={(value) => updateContent({ variant: value })}>
                    <SelectTrigger aria-label="סגנון">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TEXT_BLOCK_VARIANTS.map((variant) => (
                        <SelectItem key={variant.value} value={variant.value}>{variant.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>טקסט שאלה</Label>
                  <Input aria-label="טקסט שאלה" value={draft.content_schema?.label || ''} onChange={(event) => updateContent({ label: event.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label>הסבר</Label>
                  <Textarea aria-label="הסבר" rows={3} value={draft.content_schema?.description || ''} onChange={(event) => updateContent({ description: event.target.value })} />
                </div>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label>סוג שאלה</Label>
                    <Select value={draft.content_schema?.question_type || 'short_text'} onValueChange={(value) => updateContent({ question_type: value, options: ['single_select', 'multi_select', 'approval', 'yes_no'].includes(value) ? questionOptions : [] })}>
                      <SelectTrigger aria-label="סוג שאלה">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {QUESTION_TYPE_DEFINITIONS.map((definition) => (
                          <SelectItem key={definition.type} value={definition.type}>{definition.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label>דוגמה בתוך השדה</Label>
                    <Input aria-label="דוגמה בתוך השדה" value={draft.content_schema?.placeholder || ''} onChange={(event) => updateContent({ placeholder: event.target.value })} />
                  </div>
                </div>
                <label className="flex items-center justify-between rounded-2xl border border-slate-200 px-4 py-3">
                  <span className="text-sm font-medium text-slate-800">שדה חובה</span>
                  <input
                    type="checkbox"
                    className="h-5 w-5 accent-primary"
                    checked={Boolean(draft.content_schema?.required)}
                    onChange={(event) => updateContent({ required: event.target.checked })}
                  />
                </label>
                {['single_select', 'multi_select', 'approval'].includes(draft.content_schema?.question_type) ? (
                  <div className="space-y-2">
                    <Label>אפשרויות</Label>
                    {questionOptions.map((option, index) => (
                      <div key={`${draft.id || 'draft'}_option_${index}`} className="flex items-center gap-2">
                        <Input aria-label={`אפשרות ${index + 1}`}
                          value={option.label || ''}
                          onChange={(event) => {
                            const nextOptions = questionOptions.map((currentOption, optionIndex) => (
                              optionIndex === index
                                ? { ...currentOption, label: event.target.value, value: draft.content_schema?.question_type === 'approval' ? true : event.target.value }
                                : currentOption
                            ));
                            updateContent({ options: nextOptions });
                          }}
                        />
                        {draft.content_schema?.question_type !== 'approval' ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="icon"
                            aria-label={`מחיקת האפשרות ${option.label || index + 1}`}
                            onClick={() => updateContent({ options: questionOptions.filter((_, optionIndex) => optionIndex !== index) })}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                    {draft.content_schema?.question_type !== 'approval' ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full"
                        onClick={() => updateContent({ options: [...questionOptions, { value: `אפשרות ${questionOptions.length + 1}`, label: `אפשרות ${questionOptions.length + 1}` }] })}
                      >
                        הוספת אפשרות
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button className="gap-2" onClick={saveDraft} disabled={saving}>
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                {draft.id ? 'שמירת השינויים' : 'יצירת בלוק משותף'}
              </Button>
              {draft.id ? (
                <Button variant="outline" className="gap-2" onClick={deactivateDraft} disabled={saving || !draft.is_active || blockIsInUse}>
                  <Trash2 className="h-4 w-4" />
                  השבתת הבלוק
                </Button>
              ) : null}
            </div>

            {draft.id && blockIsInUse ? (
              <Alert>
                <AlertDescription>אי אפשר להשבית בלוק משותף כל עוד הוא עדיין בשימוש בטפסים. יש לנתק אותו מהטפסים או להפוך את המופעים למקומיים קודם.</AlertDescription>
              </Alert>
            ) : null}

            {draft.id ? (
              <div className="space-y-3 rounded-3xl border border-slate-200 bg-slate-50 p-4">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-semibold text-slate-900">בשימוש בטפסים</h4>
                  <Badge variant="outline">{draft.usage_count || 0}</Badge>
                </div>
                {!draft.usage?.length ? (
                  <p className="text-sm text-slate-500">הבלוק עדיין לא שובץ באף טופס.</p>
                ) : (
                  <div className="space-y-2">
                    {draft.usage.map((entry) => (
                      <button
                        type="button"
                        key={entry.form_id}
                        onClick={() => confirmLeave(() => navigate(`/forms/${entry.form_id}/preview`))}
                        className="w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-start shadow-sm hover:border-slate-300"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-900">{entry.form?.name || 'טופס ללא שם'}</span>
                          <Badge variant="outline">{usageScopeLabel(entry.usage_scope)}</Badge>
                          {!entry.form?.is_active ? <Badge variant="destructive">מושבת</Badge> : null}
                        </div>
                        <p className="mt-1 text-xs text-slate-500">
                          גרסה {entry.form?.version || '—'} · {entry.placement_count || 0} מופעים בטופס
                        </p>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </CardContent>
        </Card>
        )}
      </div>
    </PageLayout>
  );
}
