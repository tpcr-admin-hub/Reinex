const OPEN_LAYERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
const CLOSING_MS = 500;

/**
 * An open dialog or menu keeps the rest of the page from being clicked, with a style on the body. When
 * the page is left while one of them is still closing, that style can stay, and no click works until a
 * refresh. Called after every navigation: once the closing is over and nothing is open, the page is
 * released. Returns the cancel function.
 */
export function releasePageAfterNavigation(doc = document, wait = setTimeout, cancel = clearTimeout) {
  const timer = wait(() => {
    if (doc.body.style.pointerEvents === 'none' && !doc.querySelector(OPEN_LAYERS)) {
      doc.body.style.pointerEvents = '';
    }
  }, CLOSING_MS);
  return () => cancel(timer);
}
