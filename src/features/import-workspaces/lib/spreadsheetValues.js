/**
 * What an uploaded spreadsheet holds, as the import reads it: every cell is text or null. Nothing is
 * dropped quietly: columns that share a name both stay, a column without a name that holds data gets
 * one, and a value that cannot be read as a phone keeps its text, so the check that follows marks it.
 */
const PHONE_HEADER_RE = /phone|tel|mobile|טלפון|נייד|פלאפון/i;
const ID_HEADER_RE = /\bid\b|\bidentity\b|ת\.?ז|תעודת|מספר זהות/i;
const LONGEST_PHONE = 12; // 972 and nine digits

const pad = (value) => String(value).padStart(2, '0');

/** A spreadsheet date has no time zone; exceljs gives it as UTC. A time alone is a date of 1899. */
function formatSpreadsheetDate(date) {
  if (Number.isNaN(date.getTime())) return null;
  if (date.getUTCFullYear() < 1900) return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** The plain value of a cell: a formula's result, a link's text, rich text joined; an error is empty. */
function plainValue(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || raw instanceof Date) return raw;
  if (Array.isArray(raw.richText)) return raw.richText.map((part) => part.text ?? '').join('');
  return plainValue(raw.result ?? raw.text ?? null);
}

function isIsraeliId(nineDigits) {
  const sum = [...nineDigits].reduce((total, digit, index) => {
    const product = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return total + (product > 9 ? product - 9 : product);
  }, 0);
  return sum % 10 === 0;
}

/** Excel drops the zeros an identity number starts with. They return only when the check digit agrees. */
function restoreIdentityZeros(digits) {
  if (digits.length < 5 || digits.length > 8) return digits;
  const padded = digits.padStart(9, '0');
  return isIsraeliId(padded) ? padded : digits;
}

export function normaliseValue(raw, header) {
  const value = plainValue(raw);
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return formatSpreadsheetDate(value);
  const text = String(value).trim();
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (PHONE_HEADER_RE.test(header)) {
    if (digits.length > LONGEST_PHONE) return text;
    return (/^972\d{8,9}$/.test(digits) ? `0${digits.slice(3)}` : digits) || null;
  }
  if (ID_HEADER_RE.test(header)) return restoreIdentityZeros(digits) || null;
  return text;
}

/** The name if it is free, else "name (2)", "name (3)"... */
function uniqueName(name, taken) {
  let candidate = name;
  for (let copy = 2; taken.has(candidate); copy += 1) candidate = `${name} (${copy})`;
  taken.add(candidate);
  return candidate;
}

const COLUMN_NAME_RE = /שם|משפחה|טלפון|נייד|ת\.?ז|זהות|תאריך|לידה|מייל|כתובת|הורה|אמא|אבא|קרבה|מדריך|שירות|הערות|name|phone|mobile|mail|birth|date|\bid\b/i;
const HEADER_SEARCH_ROWS = 10;

const textsOf = (row) => Array.from(row, (cell) => normaliseValue(cell, '') ?? '');

/**
 * The index of the row with the column names: the first one that is not empty. When it holds one text
 * only (a title above the table; a merged cell repeats its text), it is the first row below with two
 * known column names. -1 when every row is empty.
 */
function findHeaderRow(table) {
  let first = -1;
  for (const [index, row] of table.slice(0, HEADER_SEARCH_ROWS).entries()) {
    const names = new Set(textsOf(row).filter(Boolean));
    if (first < 0 && names.size > 0) first = index;
    if (first === index && names.size > 1) return index;
    if ([...names].filter((name) => COLUMN_NAME_RE.test(name)).length > 1) return index;
  }
  return first;
}

/** A table as { headers, rows } from its rows of cells, or null when it has no column names. */
export function parseTable(table) {
  const headerRow = findHeaderRow(table);
  if (headerRow < 0) return null;
  const cells = table.slice(headerRow + 1);
  const width = table.reduce((longest, row) => Math.max(longest, row.length), 0);
  const names = textsOf(table[headerRow]);
  const titles = Array.from({ length: width }, (_, index) => names[index] ?? '');

  const taken = new Set(titles.filter(Boolean));
  const columns = titles
    .map((title, index) => ({ title, index, first: titles.indexOf(title) === index }))
    .filter(({ title, index }) => title || cells.some((row) => normaliseValue(row[index], '') !== null))
    .map(({ title, index, first }) => ({
      index,
      header: title && first ? title : uniqueName(title || `עמודה ${index + 1}`, taken),
    }));

  const rows = cells
    .map((row) => Object.fromEntries(columns.map(({ header, index }) => [header, normaliseValue(row[index], header)])))
    .filter((row) => Object.values(row).some((value) => value !== null));
  return { headers: columns.map(({ header }) => header), rows };
}

/** An exceljs sheet as { headers, rows, sheetName }, or null when it has no column names. */
export function parseExcelSheet(sheet) {
  const table = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    table.push(Array.from({ length: sheet.columnCount }, (_, column) => row.getCell(column + 1).value));
  });
  const parsed = parseTable(table);
  return parsed && { ...parsed, sheetName: sheet.name };
}
