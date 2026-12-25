import { hasUnsavedChanges } from './unsaved-changes.js';

/** The browser's own question before a refresh or a closed tab, while a form holds unsaved typing. */
export function installLeavePrompt(target = window) {
  target.addEventListener('beforeunload', (event) => {
    if (hasUnsavedChanges()) event.preventDefault();
  });
}
