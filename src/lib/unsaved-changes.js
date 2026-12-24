/**
 * The open forms that hold typing nobody saved yet. A form registers through `useDiscardGuard`
 * (src/hooks/useDiscardGuard.jsx); the menu links and the browser's own "leave page" prompt ask
 * `hasUnsavedChanges()`.
 */
export function createUnsavedChanges() {
  const dirtyForms = new Set();
  return {
    set(formKey, isDirty) {
      if (isDirty) dirtyForms.add(formKey);
      else dirtyForms.delete(formKey);
    },
    hasAny() {
      return dirtyForms.size > 0;
    },
    clear() {
      dirtyForms.clear();
    },
  };
}

const appForms = createUnsavedChanges();

export const setUnsavedChanges = (formKey, isDirty) => appForms.set(formKey, isDirty);
export const hasUnsavedChanges = () => appForms.hasAny();
export const clearUnsavedChanges = () => appForms.clear();
