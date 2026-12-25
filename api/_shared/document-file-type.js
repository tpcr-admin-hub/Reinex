// The type of an uploaded document, decided from its content. The content type and the extension that
// are stored come from here, never from the request.

const STARTS = [
  { type: 'application/pdf', extension: 'pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { type: 'image/jpeg', extension: 'jpg', bytes: [0xff, 0xd8, 0xff] },
  { type: 'image/png', extension: 'png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: 'image/gif', extension: 'gif', bytes: [0x47, 0x49, 0x46, 0x38] },
];
const DOC = { type: 'application/msword', extension: 'doc' };
const XLS = { type: 'application/vnd.ms-excel', extension: 'xls' };
const DOCX = { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx' };
const XLSX = { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx' };

// Types a browser shows as a picture or a page; the rest are always downloaded.
const INLINE_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']);

const startsWith = (buffer, bytes) => bytes.every((byte, index) => buffer[index] === byte);

/** `{ type, extension }` of a supported document, or null. The name only tells .doc from .xls. */
export function detectDocumentType(buffer, fileName = '') {
  if (!Buffer.isBuffer(buffer)) return null;
  const known = STARTS.find(({ bytes }) => startsWith(buffer, bytes));
  if (known) return { type: known.type, extension: known.extension };
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return { type: 'image/webp', extension: 'webp' };
  }
  if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return /\.xls$/i.test(fileName) ? XLS : DOC;
  }
  // An Office file is a zip whose entry names are stored as plain text.
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) && buffer.includes('[Content_Types].xml')) {
    if (buffer.includes('word/')) return DOCX;
    if (buffer.includes('xl/')) return XLSX;
  }
  return null;
}

/** Whether a stored document may open inside the browser. */
export function canShowInline(type) {
  return INLINE_TYPES.has(type);
}
