/**
 * Refusing a stale edit on a table without a version column. The screen sends `expected`: the values
 * it loaded for the fields it is changing. When one of them is different in the database now, somebody
 * else changed it since, and the save is refused with 409 `record_changed` instead of overwriting it.
 * Two people who change different fields of one row do not disturb each other.
 */
function canonical(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const sameValue = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

/** The fields of `expected` whose value in `row` is different. Null and a missing value are the same. */
export function staleFields(row, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return [];
  return Object.keys(expected).filter((field) => !sameValue(row?.[field], expected[field]));
}

/**
 * Adds to an update query that the simple fields it changes still hold the value just read, so a save
 * that lands between the read and the write changes no row. Lists, objects and long texts are left to
 * `staleFields`: they do not fit a URL filter.
 */
export function whereUnchanged(query, row, fields) {
  return fields.reduce((next, field) => {
    const value = row?.[field] ?? null;
    if (value === null) return next.is(field, null);
    if (typeof value === 'object' || String(value).length > 200) return next;
    return next.eq(field, value);
  }, query);
}
