import test from 'node:test';
import assert from 'node:assert/strict';
import Papa from 'papaparse';
import { csvText, parseCsv } from './csv.js';

test('a quoted cell keeps its commas, quotes and line breaks', () => {
  const rows = [
    { id: '1', name: 'דנה "דני" כהן', notes: 'שורה א\nשורה ב', phone: '0501' },
    { id: '2', name: 'ב, ג', notes: '', phone: '0502' },
  ];
  for (const newline of ['\n', '\r\n']) {
    const parsed = parseCsv(`\uFEFF${Papa.unparse(rows, { newline, quotes: true })}`);
    assert.deepEqual(parsed, { columns: ['id', 'name', 'notes', 'phone'], rows, malformed: false });
  }
});

test('empty rows are skipped, and a column without a name does not move the others', () => {
  assert.deepEqual(parseCsv('id,,notes\n1,x,א\n,,\n\n2,y').rows, [{ id: '1', notes: 'א' }, { id: '2', notes: '' }]);
  assert.deepEqual(parseCsv('').rows, []);
  assert.deepEqual(parseCsv(null).columns, []);
});

test('a quote inside an ordinary cell is part of the text; one that is never closed is reported', () => {
  assert.deepEqual(parseCsv('id,name\n1,כ"ץ').rows, [{ id: '1', name: 'כ"ץ' }]);
  assert.equal(parseCsv('id,name\n1,"דנה\n2,רון').malformed, true);
});

test('text that a spreadsheet would run is exported as text and comes back as it was', () => {
  for (const text of ['=1+1', '+972501', '-הערה', '@שם', "'ציטוט", 'רגיל']) {
    const cell = csvText(text);
    assert.doesNotMatch(cell, /^[=+\-@]/);
    assert.equal(parseCsv(Papa.unparse([{ id: '1', text: cell }])).rows[0].text, text);
  }
  assert.equal(csvText(null), '');
});
