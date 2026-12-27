import assert from 'node:assert/strict';
import test from 'node:test';

import { canShowInline, detectDocumentType } from './document-file-type.js';

const zip = (...names) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(names.join(' '))]);

test('the type and extension of a document come from its content', () => {
  assert.deepEqual(detectDocumentType(Buffer.from('%PDF-1.7 x'), 'a.html'), { type: 'application/pdf', extension: 'pdf' });
  assert.equal(detectDocumentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).extension, 'jpg');
  assert.equal(detectDocumentType(zip('[Content_Types].xml', 'word/document.xml')).extension, 'docx');
  assert.equal(detectDocumentType(zip('[Content_Types].xml', 'xl/workbook.xml')).extension, 'xlsx');
  const oldOffice = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]);
  assert.equal(detectDocumentType(oldOffice, 'a.XLS').extension, 'xls');
  assert.equal(detectDocumentType(oldOffice, 'a.doc').extension, 'doc');
});

test('any other content is refused, whatever its name says', () => {
  assert.equal(detectDocumentType(Buffer.from('<html></html>'), 'a.pdf'), null);
  assert.equal(detectDocumentType(Buffer.from('<svg xmlns="x"/>'), 'a.png'), null);
  assert.equal(detectDocumentType(zip('other.txt'), 'a.docx'), null);
  assert.equal(detectDocumentType(Buffer.alloc(0), 'a.pdf'), null);
});

test('only pictures and PDF open inside the browser', () => {
  assert.equal(canShowInline('application/pdf'), true);
  assert.equal(canShowInline('image/png'), true);
  assert.equal(canShowInline('image/svg+xml'), false);
  assert.equal(canShowInline('text/html'), false);
  assert.equal(canShowInline(undefined), false);
});
