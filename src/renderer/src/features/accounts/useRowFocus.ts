import { useLayoutEffect, useRef, type FocusEvent } from 'react'

/** A live list can drop the focused row between key presses. Leave deliberate focus changes alone. */
export function useRowFocus(attribute: string, fallback: string) {
  const selector = `[${attribute}]:is(button, [tabindex])`
  const last = useRef<{ list: HTMLElement; row: HTMLElement; following: HTMLElement[] } | null>(null)
  useLayoutEffect(() => {
    const saved = last.current
    if (!saved || saved.row.isConnected) return
    last.current = null
    if (!saved.list.isConnected || document.activeElement !== document.body) return
    // Moving a card between columns remounts it with the same identity.
    const id = CSS.escape(saved.row.getAttribute(attribute)!)
    const next = saved.list.querySelector<HTMLElement>(`${selector}[${attribute}="${id}"]`)
      ?? saved.following.find(el => el.isConnected)
      ?? saved.list.querySelector<HTMLElement>(fallback)
    next?.focus()
  })

  return (event: FocusEvent<HTMLElement>): void => {
    const list = event.currentTarget
    const row = event.target.closest<HTMLElement>(selector)
    if (!row || !list.contains(row)) {
      last.current = null
      return
    }
    const rows = Array.from(list.querySelectorAll<HTMLElement>(selector))
    last.current = { list, row, following: rows.slice(rows.indexOf(row) + 1) }
  }
}
