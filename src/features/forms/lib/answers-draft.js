import { getQuestionsInOrder } from './form-schema.js';

// The answers of a public form until it is sent, so a refresh, or a phone that closed the page behind
// another app, does not lose them. They are medical and personal, so they stay in this tab only
// (sessionStorage: gone when it closes), for a few hours, are read only after the form itself was opened
// again with its link or code, and are removed when it is sent. A signature is not kept: it is given to
// what is sent.
const PREFIX = 'reinex_form_answers:';
const KEPT_MS = 12 * 60 * 60 * 1000;

function browserStorage() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function removeExpired(storage, now) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys.filter((name) => name?.startsWith(PREFIX))) {
    let savedAt = 0;
    try {
      savedAt = JSON.parse(storage.getItem(key))?.savedAt || 0;
    } catch {
      // Not readable: removed below.
    }
    if (now - savedAt > KEPT_MS) storage.removeItem(key);
  }
}

export function saveAnswersDraft(id, { schema, answers, intake = null }, { storage = browserStorage(), now = Date.now() } = {}) {
  if (!storage || !id) return;
  const signatures = new Set(getQuestionsInOrder(schema).filter((question) => question.type === 'signature').map((question) => question.id));
  const kept = Object.fromEntries(Object.entries(answers || {}).filter(([key]) => !signatures.has(key)));
  try {
    storage.setItem(`${PREFIX}${id}`, JSON.stringify({ savedAt: now, answers: kept, intake }));
  } catch {
    // No room or no permission: the page still asks before it closes.
  }
}

/** What was kept for this form, only for questions it still has; null when there is nothing. */
export function readAnswersDraft(id, schema, { storage = browserStorage(), now = Date.now() } = {}) {
  if (!storage || !id) return null;
  try {
    removeExpired(storage, now);
    const draft = JSON.parse(storage.getItem(`${PREFIX}${id}`) || 'null');
    if (!draft || typeof draft.answers !== 'object') return null;
    const known = new Set(getQuestionsInOrder(schema).map((question) => question.id));
    return {
      answers: Object.fromEntries(Object.entries(draft.answers || {}).filter(([key]) => known.has(key))),
      intake: draft.intake && typeof draft.intake === 'object' ? draft.intake : null,
    };
  } catch {
    return null;
  }
}

export function clearAnswersDraft(id, { storage = browserStorage() } = {}) {
  try {
    if (id) storage?.removeItem(`${PREFIX}${id}`);
  } catch {
    // Nothing was kept.
  }
}
