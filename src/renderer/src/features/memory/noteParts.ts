import type { AgentKind } from '@shared/types'

/** One paragraph an agent appended with memory_append / task_note, signed "**<author>  <yyyy-mm-dd hh:mm> UTC**". */
export interface NoteEntry {
  /** Display name: the pane's label, "helper of Lead", or the agent's name when the pane had no label. */
  who: string
  agent: AgentKind | null
  at: number
  body: string
}

export interface NoteHeading {
  id: string
  text: string
  level: number
}

const STAMP = /^\*\*(.+?)\s+(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\*\*\s*$/
const AGENTS: AgentKind[] = ['claude', 'codex', 'antigravity', 'shell']
const asAgent = (s: string): AgentKind | null => (AGENTS as string[]).includes(s.toLowerCase()) ? (s.toLowerCase() as AgentKind) : null

/** "Lead (claude)", "claude helper of Lead (claude)" or plain "codex", as memory-tools signs entries. */
function author(raw: string): Pick<NoteEntry, 'who' | 'agent'> {
  const helper = /^(\w+) helper of (.+?)(?: \((\w+)\))?$/.exec(raw)
  if (helper) return { who: `${helper[1][0].toUpperCase()}${helper[1].slice(1)} helper of ${helper[2]}`, agent: asAgent(helper[1]) }
  const labelled = /^(.+?) \((\w+)\)$/.exec(raw)
  if (labelled) return { who: labelled[1], agent: asAgent(labelled[2]) }
  const agent = asAgent(raw)
  return { who: agent ? `${raw[0].toUpperCase()}${raw.slice(1)}` : raw, agent }
}

/** Splits a note into what was written up front and the signed entries appended after it, oldest first. */
export function splitEntries(body: string): { intro: string; entries: NoteEntry[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const intro: string[] = []
  const entries: NoteEntry[] = []
  let fence = false
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const m = fence ? null : STAMP.exec(line.trim())
    if (m) {
      entries.push({ ...author(m[1].trim()), at: Date.parse(`${m[2]}T${m[3]}:00Z`), body: '' })
      continue
    }
    if (entries.length) entries[entries.length - 1].body += `${line}\n`
    else intro.push(line)
  }
  for (const e of entries) e.body = e.body.trim()
  return { intro: intro.join('\n').trim(), entries }
}

export const headingId = (text: string): string =>
  'h-' +
  text
    .toLowerCase()
    .replace(/[`*[\]]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')

/** Headings outside code blocks, for the "On this page" list. */
export function headingsOf(body: string): NoteHeading[] {
  const out: NoteHeading[] = []
  let fence = false
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const m = fence ? null : /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) out.push({ id: headingId(m[2]), text: m[2].replace(/[`*]|\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_s, slug, label) => label || slug || ''), level: m[1].length })
  }
  return out
}

export function wordCount(body: string): number {
  return body.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
}
