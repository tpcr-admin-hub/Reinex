/**
 * One quoted cell of a CSV file made in the browser. Text that a spreadsheet would run as a formula
 * gets a leading apostrophe, as in the server's exports (api/_shared/csv.js).
 */
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = typeof value !== 'number' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
