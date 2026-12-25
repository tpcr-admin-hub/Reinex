/**
 * Saving only what the user changed, for records several people edit (the server half is
 * api/_shared/expected-values.js). A form opened a while ago must not write back values somebody
 * else changed meanwhile.
 */
function canonical(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function sameValue(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

/**
 * What to send. `before` and `after` are request bodies built by the same function, from the record
 * the form was opened with and from the form now; `loaded` is that record as the API returned it.
 * Returns the changed fields and, for each, the loaded value (`expected`), which the server compares
 * with the database: a different value there is refused with `record_changed`.
 */
export function changedFields(before, after, loaded) {
  const changes = {};
  const expected = {};
  for (const key of Object.keys(after)) {
    if (sameValue(before?.[key], after[key])) continue;
    changes[key] = after[key];
    expected[key] = loaded?.[key] ?? null;
  }
  return { changes, expected, isEmpty: Object.keys(changes).length === 0 };
}

/**
 * The form after `record_changed`: what the user typed stays, and every field they did not touch
 * takes the current value, so saving again changes only their fields.
 */
export function rebaseForm(openedForm, form, currentForm) {
  return Object.fromEntries(Object.keys(form).map((key) => [
    key,
    sameValue(openedForm[key], form[key]) ? currentForm[key] : form[key],
  ]));
}
