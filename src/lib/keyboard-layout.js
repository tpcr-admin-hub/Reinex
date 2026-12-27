/**
 * A search typed on the wrong keyboard: "bugv" is "נועה" typed while the keyboard was in English.
 * When a search finds nothing, it runs once more with the Hebrew letters on the same keys.
 */

// The standard Israeli keyboard (SI 1452), key by key.
const HEBREW_KEYS = Object.fromEntries([
  ...'qwertyuiop', ...'asdfghjkl;', "'", ...'zxcvbnm,./',
].map((key, index) => [key, [...'/\'קראטוןםפ', ...'שדגכעיחלךף', ',', ...'זסבהנמצתץ.'][index]]));

/** The Hebrew typed on the same keys, or '' when the query holds no English letters, holds Hebrew, or is an email. */
export function hebrewOnSameKeys(query) {
  const typed = String(query || '').toLowerCase();
  if (!/[a-z]/.test(typed) || /[א-ת@]/.test(typed)) return '';
  return [...typed].map((key) => HEBREW_KEYS[key] ?? key).join('');
}

/** `find(query)` returns the matching rows. */
export function findWithLayoutFix(query, find) {
  const rows = find(query);
  const hebrew = rows.length ? '' : hebrewOnSameKeys(query);
  return hebrew ? find(hebrew) : rows;
}

/** The same for a search on the server; `isEmpty(result)` says when it found nothing. */
export async function fetchWithLayoutFix(query, fetchResult, isEmpty) {
  const result = await fetchResult(query);
  const hebrew = isEmpty(result) ? hebrewOnSameKeys(query) : '';
  return hebrew ? fetchResult(hebrew) : result;
}
