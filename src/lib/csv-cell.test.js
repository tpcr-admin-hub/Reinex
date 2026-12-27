import test from 'node:test';
import assert from 'node:assert/strict';
import { csvCell } from './csv-cell.js';

test('a cell is quoted, and text a spreadsheet would run stays text', () => {
  assert.equal(csvCell('דנה "דני", כהן'), '"דנה ""דני"", כהן"');
  assert.equal(csvCell('=1+1'), '"\'=1+1"');
  assert.equal(csvCell(-5), '"-5"');
  assert.equal(csvCell(null), '""');
});
