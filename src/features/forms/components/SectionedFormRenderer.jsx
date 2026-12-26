import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { getVisibleSections, isQuestionItem, NEW_SECTION_TITLE, RF_BUILT_IN_SECTION_ID } from '@/features/forms/lib/form-schema.js';

function RequiredLabel({ id, htmlFor, children, required = false }) {
  return (
    <Label id={id} htmlFor={htmlFor} className="text-sm font-medium text-slate-800">
      {children}
      {required ? <span aria-hidden="true" className="ms-1 text-red-600">*</span> : null}
    </Label>
  );
}

function getInputClass(hasError) {
  return cn(
    'h-11 rounded-xl border bg-white px-3 text-sm shadow-sm transition-colors',
    hasError ? 'border-red-300 focus-visible:ring-red-300' : 'border-slate-200 focus-visible:ring-primary/30',
  );
}

// A question whose control is several elements is a named group. `data-invalid` marks it for
// focusFirstInvalidField (features/forms/lib/focus-invalid.js), which focuses the group itself.
function groupA11y(question, error, a11y) {
  return {
    tabIndex: -1,
    'aria-labelledby': `${question.id}-label`,
    'aria-describedby': a11y['aria-describedby'],
    'data-invalid': error ? 'true' : undefined,
  };
}

const GROUP_TYPES = new Set(['multi_select', 'yes_no', 'signature']);

function normalizePoints(points) {
  return Array.isArray(points)
    ? points
        .map((point) => ({
          x: Number(point?.x),
          y: Number(point?.y),
        }))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    : [];
}

function SignatureCanvas({ question, value, onChange, required, readOnly = false, error = '', a11y }) {
  const canvasRef = useRef(null);
  const wrapperRef = useRef(null);
  const [drawing, setDrawing] = useState(false);

  const strokes = useMemo(() => {
    if (value?.preview_strokes) return value.preview_strokes;
    return Array.isArray(value?.strokes) ? value.strokes : [];
  }, [value]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = '#0f172a';
    context.lineWidth = 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';

    strokes.forEach((stroke) => {
      const points = normalizePoints(stroke);
      if (!points.length) return;
      context.beginPath();
      context.moveTo(points[0].x, points[0].y);
      points.slice(1).forEach((point) => {
        context.lineTo(point.x, point.y);
      });
      context.stroke();
    });
  }, [strokes]);

  const readPoint = (event) => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    if (!canvas || !wrapper) return null;
    const rect = canvas.getBoundingClientRect();
    const clientX = event.touches?.[0]?.clientX ?? event.clientX;
    const clientY = event.touches?.[0]?.clientY ?? event.clientY;
    return {
      x: ((clientX - rect.left) / rect.width) * canvas.width,
      y: ((clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const beginStroke = (event) => {
    if (readOnly) return;
    const point = readPoint(event);
    if (!point) return;
    setDrawing(true);
    onChange?.({
      _type: 'signature',
      format: 'stroke_json',
      signed_at: new Date().toISOString(),
      strokes: [...(Array.isArray(value?.strokes) ? value.strokes : []), [point]],
    });
  };

  const extendStroke = (event) => {
    if (readOnly || !drawing) return;
    const point = readPoint(event);
    if (!point) return;
    onChange?.((previousValue) => {
      const previous = typeof previousValue === 'function' ? previousValue(value) : previousValue;
      const current = previous && typeof previous === 'object' ? previous : value;
      const existing = Array.isArray(current?.strokes) ? [...current.strokes] : [];
      if (!existing.length) {
        existing.push([point]);
      } else {
        existing[existing.length - 1] = [...normalizePoints(existing[existing.length - 1]), point];
      }
      return {
        _type: 'signature',
        format: 'stroke_json',
        signed_at: current?.signed_at || new Date().toISOString(),
        strokes: existing,
      };
    });
  };

  const endStroke = () => {
    setDrawing(false);
  };

  const clear = () => {
    if (readOnly) return;
    onChange?.({
      _type: 'signature',
      format: 'stroke_json',
      signed_at: null,
      strokes: [],
    });
  };

  return (
    <div role="group" {...groupA11y(question, error, a11y)} className="space-y-2">
      <div
        ref={wrapperRef}
        className={cn(
          'rounded-2xl border bg-white p-3 shadow-sm',
          error ? 'border-red-300' : 'border-slate-200',
          readOnly ? 'opacity-90' : '',
        )}
      >
        <canvas
          id={question.id}
          ref={canvasRef}
          width={640}
          height={220}
          className="h-[220px] w-full rounded-xl border border-dashed border-slate-200 bg-white touch-none"
          onMouseDown={beginStroke}
          onMouseMove={extendStroke}
          onMouseUp={endStroke}
          onMouseLeave={endStroke}
          onTouchStart={beginStroke}
          onTouchMove={extendStroke}
          onTouchEnd={endStroke}
        />
        <div className="mt-3 flex items-center justify-between">
          <p className="text-xs text-slate-500">
            {required ? 'שדה חובה. יש לחתום ישירות בתוך האזור.' : 'אפשר לחתום בעזרת עכבר או אצבע.'}
          </p>
          {!readOnly ? (
            <Button type="button" variant="outline" size="sm" onClick={clear}>
              ניקוי החתימה
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SingleSelectField({ question, value, onChange, readOnly, error, a11y }) {
  return (
    <div className="space-y-2">
      <select
        id={question.id}
        value={value ?? ''}
        disabled={readOnly}
        {...a11y}
        className={cn(
          'h-11 w-full rounded-xl border bg-white px-3 text-sm shadow-sm',
          error ? 'border-red-300' : 'border-slate-200',
        )}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{question.placeholder || 'בחרו אפשרות'}</option>
        {(question.options || []).map((option) => (
          <option key={String(option.value)} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function MultiSelectField({ question, value, onChange, readOnly, error, a11y }) {
  const selectedValues = Array.isArray(value) ? value : [];
  return (
    <div role="group" {...groupA11y(question, error, a11y)} className="space-y-2">
      <div className={cn('rounded-2xl border bg-white p-3 shadow-sm', error ? 'border-red-300' : 'border-slate-200')}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {(question.options || []).map((option) => (
            <label key={String(option.value)} className="flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-3 text-sm text-slate-700">
              <Checkbox
                checked={selectedValues.includes(option.value)}
                disabled={readOnly}
                onCheckedChange={(checked) => {
                  if (readOnly) return;
                  const nextValues = checked
                    ? Array.from(new Set([...selectedValues, option.value]))
                    : selectedValues.filter((item) => item !== option.value);
                  onChange(nextValues);
                }}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

function YesNoField({ question, value, onChange, readOnly, error, a11y }) {
  return (
    <div role="radiogroup" aria-required={question.required || undefined} {...groupA11y(question, error, a11y)} className="space-y-2">
      <div className={cn('rounded-2xl border bg-white p-3 shadow-sm', error ? 'border-red-300' : 'border-slate-200')}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {[
            { value: true, label: 'כן' },
            { value: false, label: 'לא' },
          ].map((option) => {
            const checked = value === option.value;
            return (
              <label
                key={String(option.value)}
                className={cn(
                  'flex items-center justify-between rounded-xl border px-4 py-3 text-sm transition-colors',
                  checked ? 'border-primary bg-primary/10 text-primary' : 'border-slate-200 bg-slate-50 text-slate-700',
                  readOnly ? 'opacity-70' : 'cursor-pointer hover:border-slate-300 hover:bg-white',
                )}
              >
                <span className="font-medium">{option.label}</span>
                <input
                  type="radio"
                  name={question.id}
                  checked={checked}
                  disabled={readOnly}
                  className="h-4 w-4 accent-primary"
                  onChange={() => onChange(option.value)}
                />
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ApprovalField({ question, value, onChange, readOnly, error, a11y }) {
  return (
    <div className="space-y-2">
      <label className={cn('flex items-start gap-3 rounded-2xl border bg-white p-4 shadow-sm', error ? 'border-red-300' : 'border-slate-200')}>
        <Checkbox
          id={question.id}
          checked={value === true}
          disabled={readOnly}
          {...a11y}
          onCheckedChange={(checked) => onChange(checked === true)}
        />
        <div className="space-y-1">
          <span className="text-sm font-medium text-slate-800">{question.options?.[0]?.label || 'אני מאשר/ת'}</span>
          {question.description ? <p className="text-xs text-slate-500">{question.description}</p> : null}
        </div>
      </label>
    </div>
  );
}

function QuestionField({ question, value, onChange, readOnly, error, a11y, inputAction = null }) {
  switch (question.type) {
    case 'long_text':
      return (
        <div className="space-y-2">
          <div className="relative">
            <Textarea
              id={question.id}
              rows={4}
              value={value ?? ''}
              disabled={readOnly}
              {...a11y}
              placeholder={question.placeholder}
              className={cn(
                'min-h-[120px] rounded-xl border bg-white px-3 py-2 text-sm shadow-sm',
                inputAction ? 'pe-12' : '',
                error ? 'border-red-300' : 'border-slate-200',
              )}
              onChange={(event) => onChange(event.target.value)}
            />
            {inputAction ? <div className="absolute end-1 top-1">{inputAction}</div> : null}
          </div>
        </div>
      );
    case 'number':
      return (
        <div className="space-y-2">
          <Input id={question.id} type="number" value={value ?? ''} disabled={readOnly} {...a11y} placeholder={question.placeholder} className={getInputClass(Boolean(error))} onChange={(event) => onChange(event.target.value === '' ? '' : Number(event.target.value))} />
        </div>
      );
    case 'date':
      return (
        <div className="space-y-2">
          <Input id={question.id} type="date" value={value ?? ''} disabled={readOnly} {...a11y} className={getInputClass(Boolean(error))} onChange={(event) => onChange(event.target.value)} />
        </div>
      );
    case 'phone':
      return (
        <div className="space-y-2">
          <Input id={question.id} type="tel" dir="ltr" autoComplete="tel" value={value ?? ''} disabled={readOnly} {...a11y} placeholder={question.placeholder || '05X-XXXXXXX'} className={getInputClass(Boolean(error))} onChange={(event) => onChange(event.target.value)} />
        </div>
      );
    case 'email':
      return (
        <div className="space-y-2">
          <Input id={question.id} type="email" dir="ltr" autoComplete="email" value={value ?? ''} disabled={readOnly} {...a11y} placeholder={question.placeholder || 'name@example.com'} className={getInputClass(Boolean(error))} onChange={(event) => onChange(event.target.value)} />
        </div>
      );
    case 'israeli_id':
      return (
        <div className="space-y-2">
          <Input id={question.id} inputMode="numeric" value={value ?? ''} disabled={readOnly} {...a11y} placeholder={question.placeholder || 'מספר זהות'} className={getInputClass(Boolean(error))} onChange={(event) => onChange(event.target.value.replace(/\D/g, ''))} />
        </div>
      );
    case 'single_select':
      return <SingleSelectField question={question} value={value} onChange={onChange} readOnly={readOnly} error={error} a11y={a11y} />;
    case 'multi_select':
      return <MultiSelectField question={question} value={value} onChange={onChange} readOnly={readOnly} error={error} a11y={a11y} />;
    case 'yes_no':
      return <YesNoField question={question} value={value} onChange={onChange} readOnly={readOnly} error={error} a11y={a11y} />;
    case 'approval':
      return <ApprovalField question={question} value={value} onChange={onChange} readOnly={readOnly} error={error} a11y={a11y} />;
    case 'signature':
      return <SignatureCanvas question={question} value={value} onChange={onChange} required={question.required} readOnly={readOnly} error={error} a11y={a11y} />;
    case 'short_text':
    default:
      return (
        <div className="space-y-2">
          <div className="relative">
            <Input
              id={question.id}
              value={value ?? ''}
              disabled={readOnly}
              {...a11y}
              placeholder={question.placeholder}
              className={cn(getInputClass(Boolean(error)), inputAction ? 'pe-12' : '')}
              onChange={(event) => onChange(event.target.value)}
            />
            {inputAction ? <div className="absolute end-1 top-1/2 -translate-y-1/2">{inputAction}</div> : null}
          </div>
        </div>
      );
  }
}

function SharedBadge({ item }) {
  if (!item?.resolved_from_shared) return null;
  return <Badge variant="outline">משותף</Badge>;
}

function TextBlock({ item, onSharedItemSelect }) {
  const variantClass = item.variant === 'warning'
    ? 'border-amber-200 bg-amber-50/80'
    : item.variant === 'success'
      ? 'border-emerald-200 bg-emerald-50/80'
      : 'border-slate-200 bg-slate-50/80';

  return (
    <div className={cn('rounded-2xl border px-4 py-4 shadow-sm', variantClass)}>
      <div className="mb-2 flex items-center gap-2">
        <p className="text-sm font-semibold text-slate-900">{item.title || 'מידע חשוב'}</p>
        <SharedBadge item={item} />
        {item?.shared_block_id && onSharedItemSelect ? (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => onSharedItemSelect(item)}>
            פרטי מקור
          </Button>
        ) : null}
      </div>
      {item.content ? <p className="text-sm leading-6 text-slate-700 whitespace-pre-wrap">{item.content}</p> : null}
      {item.missing_shared_block ? <p className="text-xs text-red-600">הבלוק המשותף הזה כבר לא זמין.</p> : null}
    </div>
  );
}

export default function SectionedFormRenderer({
  schema,
  visibilityRules = [],
  sharedBlockMap = {},
  answers = {},
  evaluationAnswers,
  onAnswersChange,
  onSharedItemSelect,
  renderQuestionInputAction,
  readOnly = false,
  validationErrors = {},
  className,
}) {
  const effectiveAnswers = evaluationAnswers && typeof evaluationAnswers === 'object' ? evaluationAnswers : answers;
  const visibleSections = useMemo(
    () => getVisibleSections(schema, visibilityRules, effectiveAnswers, sharedBlockMap),
    [schema, visibilityRules, effectiveAnswers, sharedBlockMap],
  );

  const updateAnswer = (questionId, nextValue) => {
    const resolvedValue = typeof nextValue === 'function' ? nextValue(answers[questionId]) : nextValue;
    onAnswersChange?.({
      ...answers,
      [questionId]: resolvedValue,
    });
  };

  return (
    <div className={cn('space-y-5', className)}>
      {visibleSections.map((section) => (
        <div key={section.id} className={section.id === RF_BUILT_IN_SECTION_ID ? 'rounded-3xl border border-violet-200 bg-violet-50/30 p-5 shadow-sm' : 'rounded-3xl border border-slate-200 bg-white p-5 shadow-sm'}>
          <div className="mb-4 space-y-1">
            {section.title === NEW_SECTION_TITLE ? null : <h4 className={section.id === RF_BUILT_IN_SECTION_ID ? 'text-sm font-semibold text-violet-900' : 'text-sm font-semibold text-slate-900'}>{section.title}</h4>}
            {section.description ? <p className="text-xs text-slate-500">{section.description}</p> : null}
          </div>
          <div className="space-y-4">
            {section.items.map((item) => {
              if (!isQuestionItem(item)) {
                return <TextBlock key={item.id} item={item} onSharedItemSelect={onSharedItemSelect} />;
              }

              const question = {
                ...item,
                type: item.question_type,
              };
              const inputAction = renderQuestionInputAction?.(question) || null;
              const error = validationErrors?.[question.id] || '';
              const hasDescription = Boolean(question.description) && question.type !== 'approval';
              const a11y = {
                'aria-required': question.required || undefined,
                'aria-invalid': error ? true : undefined,
                'aria-describedby': [hasDescription && `${question.id}-description`, error && `${question.id}-error`].filter(Boolean).join(' ') || undefined,
              };

              return (
                <div key={question.id} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <RequiredLabel id={`${question.id}-label`} htmlFor={GROUP_TYPES.has(question.type) ? undefined : question.id} required={question.required}>{question.label}</RequiredLabel>
                    <SharedBadge item={item} />
                    {item?.shared_block_id && onSharedItemSelect ? (
                      <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => onSharedItemSelect(item)}>
                        פרטי מקור
                      </Button>
                    ) : null}
                  </div>
                  {hasDescription ? (
                    <p id={`${question.id}-description`} className="text-xs text-slate-500">{question.description}</p>
                  ) : null}
                  {item.missing_shared_block ? (
                    <p className="text-xs text-red-600">השאלה המשותפת הזו כבר לא זמינה.</p>
                  ) : null}
                  {!item.unavailable_shared_item ? (
                    <QuestionField
                      question={question}
                      a11y={a11y}
                      value={answers?.[question.id]}
                      onChange={(nextValue) => updateAnswer(question.id, nextValue)}
                      readOnly={readOnly}
                      error={error}
                      inputAction={inputAction}
                    />
                  ) : null}
                  {error && !item.unavailable_shared_item ? (
                    <p id={`${question.id}-error`} className="text-xs text-red-600">{error}</p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
