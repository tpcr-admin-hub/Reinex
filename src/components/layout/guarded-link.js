import { hasUnsavedChanges } from '../../lib/unsaved-changes.js';

/** Click handler for a menu link: with unsaved typing it stops the link and asks first. */
export function guardedLinkClick(go, confirmLeave) {
  return (event) => {
    // Opening the link in a new tab leaves this page as it is.
    if (event.ctrlKey || event.metaKey || event.shiftKey || !hasUnsavedChanges()) return;
    event.preventDefault();
    confirmLeave(go);
  };
}
