/**
 * The text of an uploaded CSV file. A file that is valid UTF-8 is read as UTF-8; anything else is the
 * plain "CSV" that Excel saves on a Hebrew Windows (windows-1255). The encoding is not guessed from
 * the letters: a guess reads a short Hebrew file as Russian, and nothing shows that it was wrong.
 */
export function decodeCsvBytes(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1255').decode(bytes);
  }
}

/** The text of a File chosen by the user. */
export async function readCsvFile(file) {
  return decodeCsvBytes(await file.arrayBuffer());
}
