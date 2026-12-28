import type { Terminal } from '@xterm/xterm'

/**
 * One IPC listener fans pty output out to the xterm instance that owns each pane,
 * instead of every pane subscribing and filtering the whole stream.
 */
const terminals = new Map<string, Terminal>()

window.api.pty.onData((id, data) => terminals.get(id)?.write(data))

export function registerTerminal(id: string, term: Terminal): () => void {
  terminals.set(id, term)
  return () => {
    if (terminals.get(id) === term) terminals.delete(id)
  }
}

export function focusTerminal(id: string): void {
  terminals.get(id)?.focus()
}
