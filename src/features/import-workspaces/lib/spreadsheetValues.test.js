import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { normaliseValue, parseExcelSheet, parseTable } from './spreadsheetValues.js';

async function readBack(rows, merged) {
  const written = new ExcelJS.Workbook();
  const sheet = written.addWorksheet('תלמידים');
  sheet.addRows(rows);
  if (merged) sheet.mergeCells(merged);
  const read = new ExcelJS.Workbook();
  await read.xlsx.load(await written.xlsx.writeBuffer());
  return parseExcelSheet(read.worksheets[0]);
}

test('columns with the same name both stay, and a column without a name keeps its data', async () => {
  const { headers, rows } = await readBack([
    ['שם', 'טלפון', 'טלפון', null, null],
    ['דנה', '0501111111', '0502222222', null, 'אלרגיה'],
  ]);
  assert.deepEqual(headers, ['שם', 'טלפון', 'טלפון (2)', 'עמודה 5']);
  assert.deepEqual(rows, [{ שם: 'דנה', טלפון: '0501111111', 'טלפון (2)': '0502222222', 'עמודה 5': 'אלרגיה' }]);
});

test('a date, a time, a link, a formula and an error are read as a person sees them', async () => {
  const { rows } = await readBack([
    ['תאריך לידה', 'שעה', 'מייל', 'גיל', 'שגיאה', 'הערה'],
    [
      new Date(Date.UTC(2015, 4, 6)), new Date(Date.UTC(1899, 11, 30, 16, 30)),
      { text: { richText: [{ text: 'a@' }, { text: 'example.test' }] }, hyperlink: 'mailto:a@example.test' },
      { formula: '5+6', result: 11 }, { formula: '1/0', result: { error: '#DIV/0!' } }, ' רגיל ',
    ],
  ]);
  assert.deepEqual(Object.values(rows[0]), ['2015-05-06', '16:30', 'a@example.test', '11', null, 'רגיל']);
});

test('a phone is its digits; two phones in one cell are not joined into one number', () => {
  assert.equal(normaliseValue('050-111 1111', 'טלפון'), '0501111111');
  assert.equal(normaliseValue('+972-50-1111111', 'טלפון'), '0501111111');
  assert.equal(normaliseValue('050-1111111 / 052-2222222', 'נייד'), '050-1111111 / 052-2222222');
});

test('an identity number gets back the zeros Excel dropped, only when its check digit agrees', () => {
  assert.equal(normaliseValue(10009, 'ת.ז'), '000010009');
  assert.equal(normaliseValue(10018, 'ת.ז'), '10018');
});

test('a title or an empty row above the column names is not taken for them', async () => {
  const table = [['שם', 'טלפון'], ['דנה', '0501111111']];
  const expected = [{ שם: 'דנה', טלפון: '0501111111' }];
  assert.deepEqual((await readBack([['רשימת תלמידים 2026'], ...table], 'A1:B1')).rows, expected);
  assert.deepEqual((await readBack([['רשימת תלמידים 2026'], [], ...table])).rows, expected);
  assert.deepEqual((await readBack([[null, null], ...table])).rows, expected);
});

test('a table whose first row has one name only keeps its first person', async () => {
  const { headers, rows } = await readBack([['שם'], ['דנה', 'לוי'], ['נועם', 'כהן']]);
  assert.deepEqual([headers, rows.length], [['שם', 'עמודה 2'], 2]);
});

test('an empty sheet is not read', async () => {
  assert.equal(await readBack([]), null);
});

test('a CSV table is read in the same way, also when its rows differ in length', () => {
  const table = [['רשימת תלמידים'], ['שם', 'טלפון', 'טלפון'], ['דנה', '050-1111111', '0502222222', 'הערה']];
  assert.deepEqual(parseTable(table), {
    headers: ['שם', 'טלפון', 'טלפון (2)', 'עמודה 4'],
    rows: [{ שם: 'דנה', טלפון: '0501111111', 'טלפון (2)': '0502222222', 'עמודה 4': 'הערה' }],
  });
});
