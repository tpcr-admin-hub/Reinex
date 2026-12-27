import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCsvBytes, readCsvFile } from './csv-decode.js';

const FIRST = 'א'.charCodeAt(0);
const LAST = 'ת'.charCodeAt(0);
const windows1255 = (text) => Uint8Array.from([...text].map((letter) => {
  const code = letter.charCodeAt(0);
  return code >= FIRST && code <= LAST ? code - FIRST + 0xe0 : code;
}));

test('the plain CSV of a Hebrew Excel is read as Hebrew, also when it is short or its Hebrew starts late', () => {
  const short = 'id,phone,name\n1,050123,דנה\n2,050123,רון';
  const late = `id,name\n${'1,x\n'.repeat(5000)}2,דנה`;
  for (const text of [short, late]) assert.equal(decodeCsvBytes(windows1255(text)), text);
});

test('UTF-8 is read as it is, with or without the mark at its start, and UTF-16 too', async () => {
  const text = 'שם,הערה\nדנה,"₪ 100 – שולם"';
  assert.equal(decodeCsvBytes(new TextEncoder().encode(text)), text);
  assert.equal(decodeCsvBytes(new TextEncoder().encode(`\uFEFF${text}`)), text);
  const utf16 = new Uint8Array(Uint16Array.from([...`\uFEFF${text}`].map((letter) => letter.charCodeAt(0))).buffer);
  assert.equal(decodeCsvBytes(utf16), text);
  assert.equal(await readCsvFile(new Blob([windows1255('דנה')])), 'דנה');
});
