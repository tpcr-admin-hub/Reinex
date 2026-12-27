import React, { useMemo, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import ConfirmDialog from '@/components/ui/ConfirmDialog.jsx';
import { Search, CheckCircle2, Plus, Trash2 } from 'lucide-react';
import { toast } from '@/lib/toast.jsx';
import { cn } from '@/lib/utils.js';
import { findWithLayoutFix } from '@/lib/keyboard-layout.js';

const TAB_ORG = 'org';
const TAB_PERSONAL = 'personal';

/**
 * Search and choose a ready answer for one question. The parent mounts it while it is open, so
 * every opening starts clean. The personal answers shown are the saved ones: an addition or a
 * deletion appears when the server confirmed it.
 */
export default function PreanswersPickerDialog({
  onClose,
  answers = [],
  personalAnswers = [],
  onSelect,
  onSavePersonal,
  canEditPersonal = false,
  questionLabel = 'שאלה',
  preanswersCapLimit,
}) {
  const showPersonalTab = personalAnswers.length > 0 || canEditPersonal;
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedAnswer, setSelectedAnswer] = useState(null);
  const [activeTab, setActiveTab] = useState(showPersonalTab ? TAB_PERSONAL : TAB_ORG);
  const [newEntry, setNewEntry] = useState('');
  const [saving, setSaving] = useState(false);
  const [answerToDelete, setAnswerToDelete] = useState(null);

  const shownAnswers = activeTab === TAB_PERSONAL ? personalAnswers : answers;
  const filteredAnswers = useMemo(() => findWithLayoutFix(
    searchQuery.trim().toLowerCase(),
    (query) => shownAnswers.filter((answer) => String(answer).toLowerCase().includes(query)),
  ), [shownAnswers, searchQuery]);
  const isFull = Boolean(preanswersCapLimit) && personalAnswers.length >= preanswersCapLimit;

  const insert = (answer) => {
    onSelect?.(answer);
    onClose?.();
  };

  const savePersonal = async (nextList, action) => {
    setSaving(true);
    try {
      await onSavePersonal?.(nextList);
      return true;
    } catch (error) {
      console.error('Failed to save personal answers', error);
      toast.apiError(error, { action, fallback: `${action} נכשלה.` });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAddPersonal = async () => {
    const trimmed = newEntry.trim();
    if (!trimmed || isFull) return;
    if (personalAnswers.includes(trimmed) || await savePersonal([...personalAnswers, trimmed], 'שמירת תשובה אישית')) {
      setNewEntry('');
    }
  };

  const handleRemovePersonal = async (value) => {
    setAnswerToDelete(null);
    const removed = await savePersonal(personalAnswers.filter((item) => item !== value), 'מחיקת תשובה אישית');
    if (removed) setSelectedAnswer((selected) => (selected === value ? null : selected));
  };

  return (
    <>
    <Dialog open onOpenChange={(next) => { if (!next) onClose?.(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>בחירת תשובה מוכנה</DialogTitle>
          <DialogDescription>{questionLabel}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {showPersonalTab ? (
            <div className="flex gap-2">
              {[[TAB_ORG, 'תשובות ארגוניות'], [TAB_PERSONAL, 'תשובות אישיות']].map(([tab, label]) => (
                <Button
                  key={tab}
                  type="button"
                  variant={activeTab === tab ? 'default' : 'outline'}
                  size="sm"
                  className="flex-1"
                  aria-pressed={activeTab === tab}
                  onClick={() => setActiveTab(tab)}
                >
                  {label}
                </Button>
              ))}
            </div>
          ) : null}
          {preanswersCapLimit ? (
            <p className={cn('text-center text-sm', activeTab === TAB_PERSONAL && isFull ? 'font-semibold text-amber-700' : 'text-neutral-600')}>
              {shownAnswers.length} מתוך {preanswersCapLimit}
            </p>
          ) : null}

          <div className="relative">
            <Search className="absolute end-3 top-1/2 -translate-y-1/2 h-4 w-4 text-neutral-400" aria-hidden="true" />
            <Input
              type="text"
              placeholder="חיפוש תשובות..."
              aria-label="חיפוש תשובות"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pe-10"
              autoFocus
            />
          </div>

          {activeTab === TAB_PERSONAL && canEditPersonal ? (
            <div className="flex gap-2 rounded-lg border border-neutral-200 bg-neutral-50 p-3">
              <Input
                type="text"
                placeholder="תשובה אישית חדשה"
                aria-label="תשובה אישית חדשה"
                value={newEntry}
                onChange={(e) => setNewEntry(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddPersonal();
                  }
                }}
                disabled={saving || isFull}
              />
              <Button
                type="button"
                onClick={handleAddPersonal}
                className="whitespace-nowrap"
                disabled={!newEntry.trim() || saving || isFull}
                aria-label="הוספת תשובה אישית"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span className="hidden sm:inline">{saving ? 'שומרים...' : 'הוספה'}</span>
              </Button>
            </div>
          ) : null}

          <div className="border rounded-lg max-h-[320px] overflow-y-auto">
            {filteredAnswers.length === 0 ? (
              <div className="p-8 text-center text-sm text-neutral-500">
                {shownAnswers.length === 0 ? 'אין תשובות מוכנות.' : 'אין תשובות שמתאימות לחיפוש.'}
              </div>
            ) : (
              <ul className="divide-y">
                {filteredAnswers.map((answer, index) => {
                  const isSelected = selectedAnswer === answer;
                  return (
                    <li key={`${activeTab}-${index}-${answer}`} className={cn('flex items-start', isSelected && 'border-e-4 border-primary bg-primary/10')}>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        className="flex min-w-0 flex-1 items-start gap-2 p-3 text-start transition-colors hover:bg-primary/5"
                        onClick={() => setSelectedAnswer(answer)}
                        onDoubleClick={() => insert(answer)}
                      >
                        <span className="w-6 text-xs leading-6 text-neutral-500">{index + 1}.</span>
                        {isSelected ? <CheckCircle2 className="mt-0.5 h-5 w-5 flex-shrink-0 text-primary" aria-hidden="true" /> : null}
                        <span className="flex-1 text-sm">{answer}</span>
                      </button>
                      {activeTab === TAB_PERSONAL && canEditPersonal ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="m-2 h-8 px-2 text-red-600"
                          aria-label="מחיקת התשובה"
                          onClick={() => setAnswerToDelete(answer)}
                          disabled={saving}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <Button type="button" onClick={() => insert(selectedAnswer)} disabled={!selectedAnswer} className="gap-2">
              הוספת התשובה לדיווח
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>
              ביטול
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
    <ConfirmDialog
      open={answerToDelete !== null}
      onOpenChange={(next) => { if (!next) setAnswerToDelete(null); }}
      title="למחוק את התשובה?"
      description={answerToDelete || ''}
      onConfirm={() => void handleRemovePersonal(answerToDelete)}
    />
    </>
  );
}
