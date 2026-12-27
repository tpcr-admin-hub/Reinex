/* eslint-env node */
import Papa from 'papaparse';
import { normalizeString } from './org-bff.js';

// A cell that starts with one of these is run as a formula when the file is opened in a spreadsheet.
const FORMULA_START = /^[=+\-@\t\r]/;
const GUARDED_TEXT = /^'(?=[=+\-@\t\r])/;

/**
 * Free text (a name, a note) as a cell of an exported CSV: text that a spreadsheet would run as a
 * formula gets a leading apostrophe. `parseCsv` takes it off, so a file that comes back is unchanged.
 */
function csvText(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return FORMULA_START.test(text) ? `'${text}` : text;
}

/**
 * Reads an uploaded CSV as { columns, rows, malformed }. A quoted cell may hold commas, quotes and
 * line breaks. `malformed` is true when a quote is never closed: the rest of the file would be read
 * as one cell, so nothing of it may be imported.
 */
function parseCsv(text) {
  const source = (typeof text === 'string' ? text : '').replace(/^\uFEFF/, '');
  const { data, errors } = Papa.parse(source, { delimiter: ',', skipEmptyLines: 'greedy' });
  const lines = data.map((line) => line.map((cell) => cell.trim().replace(GUARDED_TEXT, '')));
  const header = lines[0] || [];
  const rows = lines.slice(1)
    .map((values) => Object.fromEntries(
      header.map((column, index) => [column, values[index] ?? '']).filter(([column]) => column),
    ))
    .filter((entry) => Object.values(entry).some((value) => normalizeString(value)));
  return { columns: header.filter(Boolean), rows, malformed: errors.some((error) => error.type === 'Quotes') };
}

export { csvText, parseCsv };
