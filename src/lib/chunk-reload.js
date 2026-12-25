/**
 * Pages are loaded on demand, each from its own file. After a deploy, a tab that was open before it
 * asks for files that no longer exist. Such a tab reloads itself once to get the new version.
 *
 * It never reloads twice for the same build (no reload loop), never while a form holds unsaved
 * typing, and never offline, where a reload would replace the app with the browser's error page.
 * In those cases the caller gets a ChunkLoadError, and the error boundary offers the reload.
 */
import { hasUnsavedChanges } from './unsaved-changes.js';

const RELOADED_BUILD_KEY = 'reinex:reloaded-build';

export class ChunkLoadError extends Error {
  get name() {
    return 'ChunkLoadError';
  }

  constructor(cause) {
    super('page_file_not_loaded');
    this.cause = cause;
  }
}

/** The running build, known by the hashed file name of the entry script. */
function currentBuild() {
  return globalThis.document?.querySelector('script[type="module"][src]')?.src || 'unknown';
}

const browser = {
  build: currentBuild,
  hasUnsavedChanges,
  isOnline: () => globalThis.navigator?.onLine !== false,
  storage: () => globalThis.sessionStorage,
  reload: () => globalThis.location.reload(),
};

/** Reloads the tab for a missing page file, when that is safe. Returns whether it reloaded. */
export function reloadForNewBuild(env = browser) {
  if (env.hasUnsavedChanges() || !env.isOnline()) return false;
  try {
    const storage = env.storage();
    const build = env.build();
    if (storage.getItem(RELOADED_BUILD_KEY) === build) return false;
    storage.setItem(RELOADED_BUILD_KEY, build);
    // Without a saved mark the next load could not tell that it already reloaded.
    if (storage.getItem(RELOADED_BUILD_KEY) !== build) return false;
  } catch {
    return false;
  }
  env.reload();
  return true;
}

/** Runs a dynamic import of a page. While the tab reloads, the page stays in its loading state. */
export async function loadPageFile(importer, env = browser) {
  try {
    return await importer();
  } catch (cause) {
    if (reloadForNewBuild(env)) return new Promise(() => {});
    throw new ChunkLoadError(cause);
  }
}
