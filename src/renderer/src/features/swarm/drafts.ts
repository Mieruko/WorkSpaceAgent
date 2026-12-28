import { useEffect, useState } from 'react'

/**
 * Unsent text in the swarm forms (the mission, each chat composer). The forms unmount when the user switches
 * workspace, tab or swarm, so their text lives here, keyed by what it belongs to, and in localStorage so it
 * survives a restart too. Storage is only a convenience: when it is unavailable, drafts last for the session.
 */
const PREFIX = 'wsa.swarm.draft.'
const memory = new Map<string, string>()

export function readDraft(key: string): string {
  if (memory.has(key)) return memory.get(key)!
  try {
    return localStorage.getItem(PREFIX + key) ?? ''
  } catch {
    return ''
  }
}

export function writeDraft(key: string, text: string): void {
  if (text) memory.set(key, text)
  else memory.delete(key)
  try {
    if (text) localStorage.setItem(PREFIX + key, text)
    else localStorage.removeItem(PREFIX + key)
  } catch {
    /* Viewer convenience only. */
  }
}

/** useState for a draft: starts from the saved text and saves every change (empty text removes it). */
export function useDraft(key: string): [string, (next: string | ((current: string) => string)) => void] {
  const [text, setText] = useState(() => readDraft(key))
  useEffect(() => writeDraft(key, text), [key, text])
  return [text, setText]
}
