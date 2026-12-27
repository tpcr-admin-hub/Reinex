/**
 * The idempotency key of a form that adds a money or balance row. Sending the same content again (a
 * second click, a retry after a lost answer) sends the same key, so the server saves it once
 * (api/_shared/insert-once.js). Changed content, or a new entry after `saved()`, gets a new key.
 *
 *   const entryKey = useRef(null); entryKey.current ??= createEntryKey();
 *   const body = {...}; send({ ...body, idempotency_key: entryKey.current.keyFor(body) });
 *   entryKey.current.saved();   // only after the server answered that the row is saved
 */
export function createEntryKey(newKey = () => crypto.randomUUID()) {
  let content = null;
  let key = '';
  return {
    keyFor(body) {
      const next = JSON.stringify(body);
      if (next !== content) {
        content = next;
        key = newKey();
      }
      return key;
    },
    saved() {
      content = null;
    },
  };
}
