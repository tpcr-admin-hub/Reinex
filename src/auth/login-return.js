/** Where the user goes after signing in: the page they were on, with its query. */
const HOME_PATH = '/calendar';
const OAUTH_RETURN_KEY = 'reinex:login-return';

function isInternalPath(path) {
  return typeof path === 'string' && /^\/(?![/\\])/.test(path) && !/^\/login(?:[/?]|$)/.test(path);
}

/** @param {{ pathname?: string, search?: string } | null | undefined} from */
export function returnPathOf(from) {
  const path = `${from?.pathname || ''}${from?.search || ''}`;
  return isInternalPath(path) ? path : '';
}

/** Google and Microsoft leave the app and come back, which drops the router's state. */
export function rememberReturnPath(path, storage = globalThis.sessionStorage) {
  try {
    if (path) storage.setItem(OAUTH_RETURN_KEY, path);
    else storage.removeItem(OAUTH_RETURN_KEY);
  } catch {
    // Without storage the user lands on the calendar.
  }
}

export function resolveReturnPath(from, storage = globalThis.sessionStorage) {
  const direct = returnPathOf(from);
  if (direct) return direct;
  try {
    const remembered = storage.getItem(OAUTH_RETURN_KEY);
    if (isInternalPath(remembered)) return remembered;
  } catch {
    // Same as above.
  }
  return HOME_PATH;
}
