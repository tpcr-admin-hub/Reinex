/** The longest note: it is read at a glance, under a name on a phone. The API refuses more (student-validation.js). */
export const SAFETY_NOTE_MAX_LENGTH = 200;

function answerText(value) {
  if (typeof value === 'boolean') return value ? 'כן' : 'לא';
  if (Array.isArray(value)) return value.map(answerText).filter(Boolean).join(', ');
  return value === null || value === undefined || typeof value === 'object' ? '' : String(value).trim();
}

/**
 * The answers marked as a red flag, from the last submission of each form: an older answer to the same
 * form is out of date. They are only offered beside the field: "כן" says nothing about what to do.
 */
export function safetyNoteSuggestions(submissions) {
  const lastByForm = new Map();
  for (const submission of Array.isArray(submissions) ? submissions : []) {
    if (String(submission?.metadata?.workflow_status || '').toLowerCase() !== 'submitted') continue;
    const known = lastByForm.get(submission.form_id);
    if (!known || String(submission.submitted_at || '') > String(known.submitted_at || '')) {
      lastByForm.set(submission.form_id, submission);
    }
  }
  return [...lastByForm.values()].flatMap((submission) => {
    const hits = Array.isArray(submission?.alert_flags?.hits) ? submission.alert_flags.hits : [];
    return hits.map((hit, index) => {
      const label = String(hit?.question_label || '').trim();
      const answer = answerText(hit?.answer_value);
      return {
        key: `${submission.id}-${index}`,
        formName: submission.form_name || 'טופס',
        text: [label, answer].filter(Boolean).join(': '),
      };
    }).filter((suggestion) => suggestion.text);
  });
}

/** The note with one more answer in it, or null when it does not fit. */
export function withSuggestion(note, text) {
  const current = String(note || '').trim();
  const next = current ? `${current}, ${text}` : text;
  return next.length <= SAFETY_NOTE_MAX_LENGTH ? next : null;
}
