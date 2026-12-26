// Pure module, tested with `node --test`: relative imports only.

const HEBREW = /[\u0590-\u05FF]/;

/**
 * The Hebrew line shown inside a CSV import dialog after a failed request. The import APIs answer
 * file problems (columns, rows) with a Hebrew message and hint; anything else is a code that the
 * user must never see.
 */
export function csvImportErrorMessage(error, fallback) {
  const data = error?.data || {};
  if (data.message === 'too_many_rows') {
    return data.limit ? `אפשר לייבא עד ${data.limit} שורות בקובץ אחד.` : 'יש יותר מדי שורות בקובץ.';
  }
  if (data.message === 'empty_csv' || data.message === 'missing_csv') return 'הקובץ ריק.';
  if (data.message === 'malformed_csv') return 'בקובץ יש מרכאות שלא נסגרו, ולכן אי אפשר לדעת איפה מסתיימת כל שורה. יש לתקן ולהעלות שוב.';
  const text = [data.message, data.hint].filter((part) => typeof part === 'string' && HEBREW.test(part));
  if (text.length > 0) return text.join('. ');
  return error?.isNetworkError ? error.message : fallback;
}
