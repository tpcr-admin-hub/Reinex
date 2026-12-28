/**
 * A search text as the value of an `ilike` inside `.or(...)`: `name.ilike.${containsFilterValue(text)}`.
 * PostgREST reads commas, dots, parentheses and quotes in the filter as syntax, so the value is
 * quoted, and the LIKE wildcards are escaped, so the text is searched as it was typed.
 */
export function containsFilterValue(text) {
  const literal = String(text ?? '').replace(/[\\%_*]/g, (char) => (char === '*' ? '_' : `\\${char}`));
  return `"%${literal.replace(/["\\]/g, '\\$&')}%"`;
}
