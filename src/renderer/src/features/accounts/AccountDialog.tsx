import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'

const DismissStack = createContext<Set<() => void> | null>(null)

// The newest inline form still owns Escape when Tab moves outside it.
export function useAccountEscape(open: boolean, dismiss: () => void): void {
  const stack = useContext(DismissStack)
  const latest = useRef(dismiss)
  latest.current = dismiss
  useLayoutEffect(() => {
    if (!open || !stack) return
    const close = (): void => latest.current()
    stack.add(close)
    return () => { stack.delete(close) }
  }, [open, stack])
}

/** Native modal isolation keeps keyboard focus and pointer events out of the grid. */
export function AccountDialog({ label, onClose, children }: {
  label: string
  onClose: () => void
  children: ReactNode
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const stack = useRef(new Set<() => void>())
  function escape(): void {
    const dismiss = Array.from(stack.current).at(-1) ?? onClose
    dismiss()
  }
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  return (
    <dialog ref={ref} className="ac-overlay" aria-label={label} aria-modal="true"
      onMouseDown={e => {
        e.stopPropagation()
        if (e.target === e.currentTarget) onClose()
      }}
      onDoubleClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        escape()
      }}
      onCancel={e => { e.preventDefault(); escape() }}>
      <DismissStack.Provider value={stack.current}>{children}</DismissStack.Provider>
    </dialog>
  )
}
