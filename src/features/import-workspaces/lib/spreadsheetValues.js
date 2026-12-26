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

export function normaliseRow(rawObj, headers) {
  return Object.fromEntries(headers.map((header) => [header, normaliseValue(rawObj[header], header)]));
}

/** The name if it is free, else "name (2)", "name (3)"... */
function uniqueName(name, taken) {
  let candidate = name;
  for (let copy = 2; taken.has(candidate); copy += 1) candidate = `${name} (${copy})`;
  taken.add(candidate);
  return candidate;
}

/** An exceljs sheet as { headers, rows, sheetName }, or null when its first row has no names. */
export function parseExcelSheet(sheet) {
  const titles = Array.from({ length: sheet.columnCount }, (_, index) => (
    normaliseValue(sheet.getRow(1).getCell(index + 1).value, '') ?? ''
  ));
  if (!titles.some(Boolean)) return null;

  const cells = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber > 1) cells.push(titles.map((_, index) => row.getCell(index + 1).value));
  });

  const taken = new Set(titles.filter((title, index) => title && titles.indexOf(title) === index));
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
  return { headers: columns.map(({ header }) => header), rows, sheetName: sheet.name };
}
