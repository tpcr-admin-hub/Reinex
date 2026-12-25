/**
 * After a refused submit: scrolls to the first field marked invalid (`aria-invalid`, or `data-invalid`
 * on a group of controls) and focuses it, so on a phone the user does not have to look for it.
 * Returns whether there was one.
 */
export function focusFirstInvalidField(container = document) {
  const field = container.querySelector('[aria-invalid="true"], [data-invalid="true"]');
  if (!field) return false;
  field.scrollIntoView({ block: 'center' });
  field.focus({ preventScroll: true });
  return true;
}
