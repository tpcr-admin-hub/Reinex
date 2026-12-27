import * as React from 'react'

const TEXT_ENTRY = 'textarea, select, [contenteditable="true"], input:not([type="button"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"])'

/**
 * Returns keyboard focus to the control that opened a dialog once the dialog closes. Radix does this
 * only for dialogs with a Trigger, and most dialogs here open from state. A text field is skipped:
 * focusing it would pop up the keyboard on a phone, or reopen a list that opens on focus.
 */
export function useFocusReturn() {
  const openerRef = React.useRef(null)

  const rememberOpener = React.useCallback(() => {
    openerRef.current = document.activeElement
  }, [])

  const returnFocus = React.useCallback((event) => {
    event.preventDefault()
    const opener = openerRef.current
    openerRef.current = null
    if (opener?.isConnected && opener !== document.body && !opener.matches(TEXT_ENTRY)) {
      opener.focus({ preventScroll: true })
    }
  }, [])

  return { rememberOpener, returnFocus }
}
