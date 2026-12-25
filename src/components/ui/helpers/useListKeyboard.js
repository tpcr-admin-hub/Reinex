import React from 'react'
import { nextOptionIndex } from '@/lib/listbox-keys.js'

/**
 * Keyboard use of a text input with a list under it: the arrows open the list and mark an option,
 * Enter picks the marked one, and a screen reader follows through aria-activedescendant.
 * `onEnter` runs when nothing is marked. `startIndex` is where the first arrow press lands.
 */
export function useListKeyboard({ id, open, setOpen, count, startIndex = -1, onPick, onEnter }) {
  const generatedId = React.useId()
  const listId = `${id || generatedId}-list`
  const [activeIndex, setActiveIndex] = React.useState(-1)
  const active = open && activeIndex < count ? activeIndex : -1

  React.useEffect(() => {
    if (!open) setActiveIndex(-1)
  }, [open])

  React.useEffect(() => {
    if (active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [active, listId])

  const onKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
      setActiveIndex(nextOptionIndex({ key: event.key, index: active, count, startIndex }))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (active >= 0) onPick(active)
      else onEnter()
    }
  }

  return {
    activeIndex: active,
    clearActive: () => setActiveIndex(-1),
    inputProps: {
      role: 'combobox',
      autoComplete: 'off',
      'aria-autocomplete': 'list',
      'aria-haspopup': 'listbox',
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': active >= 0 ? `${listId}-${active}` : undefined,
      onKeyDown,
    },
    listId,
    optionId: (index) => `${listId}-${index}`,
  }
}
