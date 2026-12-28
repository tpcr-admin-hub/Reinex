import { useEffect, useState } from 'react';
import { TextAreaField } from '@/components/ui/forms-ui';
import { Button } from '@/components/ui/button.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { SAFETY_NOTE_MAX_LENGTH, safetyNoteSuggestions, withSuggestion } from '../utils/safety-note.js';

/**
 * "חשוב לדעת בשיעור": one short text the office writes and whoever gives the lesson reads. Answers marked
 * as a red flag in the client's forms are offered under it, and enter only by a press.
 */
export default function SafetyNoteField({ id = 'safety-note', value, onChange, orgId = '', clientProfileId = '', disabled = false }) {
  const [suggestions, setSuggestions] = useState([]);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let current = true;
    setSuggestions([]);
    setLoadFailed(false);
    if (!orgId || !clientProfileId) return undefined;
    authenticatedFetch('form-submissions', { params: { org_id: orgId, client_profile_id: clientProfileId, limit: 100 } })
      .then((data) => { if (current) setSuggestions(safetyNoteSuggestions(data)); })
      .catch(() => { if (current) setLoadFailed(true); });
    return () => { current = false; };
  }, [orgId, clientProfileId]);

  const text = value || '';
  const offered = suggestions.filter((suggestion) => !text.includes(suggestion.text));

  return (
    <div className="space-y-2">
      <TextAreaField
        id={id}
        name="safetyNote"
        label="חשוב לדעת בשיעור"
        value={text}
        onChange={(event) => onChange(event.target.value.slice(0, SAFETY_NOTE_MAX_LENGTH))}
        placeholder="לדוגמה: אלרגיה לדבורים, מזרק בתיק האדום"
        rows={2}
        disabled={disabled}
        description="מוצג מתחת לשם בחלון השיעור, למשרד ולמי שמעביר/ה את השיעור."
      />
      {offered.map((suggestion) => {
        const next = withSuggestion(text, suggestion.text);
        return (
          <div key={suggestion.key} className="flex flex-wrap items-center gap-x-2 text-xs text-slate-600" data-safety-suggestion>
            <span className="min-w-0 break-words">מהטופס "{suggestion.formName}": <b>{suggestion.text}</b></span>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-10 px-1 text-xs sm:h-7"
              disabled={disabled || !next}
              onClick={() => onChange(next)}
            >
              העתקה לשדה
            </Button>
            {next ? null : <span>אין מקום בשדה</span>}
          </div>
        );
      })}
      {loadFailed ? <p className="text-xs text-slate-600">תשובות מהטפסים לא נטענו. אפשר לראות אותן בלשונית "טפסים".</p> : null}
    </div>
  );
}
