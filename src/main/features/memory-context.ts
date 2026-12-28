import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { MemoryNoteMeta } from '../../shared/features/memory'
import { MEMORY_DIR } from '../../shared/features/memory'
import { memoryStore, type MemoryStore } from './memory'
import { taskMemoryFindings } from './swarm-memory'

export const MAX_MEMORY_CONTEXT = 16_000
const MAX_INDEX = 60
const MAX_LOADED = 6
const MAX_EXCERPT = 2000
const OVERVIEW = ['index', 'overview', 'project-overview', 'architecture', 'decisions', 'conventions', 'gotchas', 'setup']

export const MEMORY_POLICY =
  'Use relevant project Memory when working. Search for missing context with memory_search and open linked notes with memory_read as needed. ' +
  'Refresh with memory_context after changes or context loss. If tools fail, read the Markdown files in the memory directory. ' +
  'Verify remembered claims against the code and follow project and user instructions.'

export const SWARM_MEMORY_HINT =
  'Use memory_context() for this assignment if its current Memory is missing from this conversation. Refresh on a task or note change, context loss or failed load. Open linked notes as needed.'

type Reader = Pick<MemoryStore, 'contextBatch'>

export interface LoadedMemory {
  text: string
  total: number
  loaded: string[]
  status: 'ready' | 'empty' | 'unavailable'
  version?: string
}

const short = (value: string, limit: number): string => value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
const words = (query: string): string[] => [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])]
  .filter((word) => !['the', 'and', 'with', 'for', 'from', 'this', 'that', 'please', 'implement', 'task', 'của', 'cho', 'với', 'các', 'một', 'trong'].includes(word)).slice(0, 8)

/** Reads current files at every call; never writes to or creates project instructions or memory. */
export async function loadMemoryContext(root: string, query = '', taskId?: string, store: Reader = memoryStore, includeSlugs: string[] = [],
  delivery: { session?: string; reviewing?: boolean } = {}): Promise<LoadedMemory> {
  const directory = join(root, MEMORY_DIR)
  const header = [
    '# Automatically loaded project memory',
    `Project: ${root}`,
    `Memory directory: ${directory}`,
    MEMORY_POLICY
  ].join('\n')
  try {
    const tokens = words(query)
    const { notes, hits, read } = await store.contextBatch(root, tokens, MAX_LOADED)
    const snapshot = (text: string, loaded: string[], indexed: MemoryNoteMeta[]): LoadedMemory => {
      // A version can be presented only by a reader that saw this result. Include edits beyond truncated excerpts.
      const version = createHash('sha256').update(JSON.stringify([delivery.session, root, taskId, query, includeSlugs,
        indexed.map((n) => [n.slug, n.updatedAt, n.size]), text])).digest('hex').slice(0, 24)
      return { text: `Memory version: ${version}\n${text}`, total: notes.length, loaded, version, status: notes.length ? 'ready' : 'empty' }
    }
    if (!notes.length) return snapshot(`${header}\n\nMemory is empty. No previous project findings are available.`, [], [])
    const relevance = new Map<string, number>()
    for (const list of hits) for (const hit of list) relevance.set(hit.slug, (relevance.get(hit.slug) ?? 0) + hit.score)
    const preferred = [...new Set(includeSlugs)]
    const priority = (note: MemoryNoteMeta): number =>
      (taskId && note.slug === `tasks/${taskId}` ? 1_000_000 : 0) +
      (preferred.includes(note.slug) ? 100_000 - preferred.indexOf(note.slug) : 0) +
      (relevance.get(note.slug) ?? 0) * 100 +
      (OVERVIEW.includes(note.slug) ? 50 - OVERVIEW.indexOf(note.slug) : 0)
    const scoped = preferred.length > 0
    const ranked = notes.filter((n) => !scoped || priority(n) > 0)
      .sort((a, b) => priority(b) - priority(a) || b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
    const lines = [header, '', scoped ? `Assignment memory (${ranked.length} relevant notes; memory_search can find others):` : `Memory index (${notes.length} notes):`]
    const indexed = ranked.slice(0, MAX_INDEX)
    for (const note of indexed) lines.push(`- [[${note.slug}]] ${short(note.title.replace(/[\r\n]/g, ' '), 80)}`)
    if (ranked.length > MAX_INDEX) lines.push(`Index abbreviated. Use memory_list or inspect ${directory} for all notes.`)
    lines.push('', 'Note excerpts (read the full note when needed):')
    const loaded: string[] = []
    for (const meta of ranked.slice(0, MAX_LOADED)) {
      const note = await read(meta.slug)
      if (!note) throw new Error('Memory changed while loading.')
      let body = scoped && taskId && note.slug === `tasks/${taskId}` ? taskMemoryFindings(note.body, delivery.reviewing) : note.body
      const position = tokens.map((token) => body.toLowerCase().indexOf(token)).filter((at) => at >= 0).sort((a, b) => a - b)[0] ?? 0
      if (body.length > MAX_EXCERPT && position > MAX_EXCERPT / 2) body = `[… earlier text omitted]\n${body.slice(Math.max(0, position - 200))}`
      const excerpt = `\n## [[${note.slug}]] ${short(note.title.replace(/[\r\n]/g, ' '), 80)}\n${short(body, MAX_EXCERPT)}\n${body.length > MAX_EXCERPT ? '[Excerpt truncated; read the full note.]' : ''}`
      if (lines.join('\n').length + excerpt.length > MAX_MEMORY_CONTEXT - 200) break
      lines.push(excerpt)
      loaded.push(note.slug)
    }
    lines.push('', `Read ${loaded.length} of ${ranked.length} notes. Open additional notes as needed.`)
    return snapshot(short(lines.join('\n'), MAX_MEMORY_CONTEXT - 50), loaded, indexed)
  } catch {
    return { text: `${header}\n\nProject memory could not be loaded. Retry memory_context or read the directory with file tools; do not claim it was read.`, total: 0, loaded: [], status: 'unavailable' }
  }
}

export const MEMORY_REMINDER = 'Use relevant Memory already visible in this conversation. Call memory_context if it is missing, stale or failed to load.'

/**
 * Headless routine runs have no workspace_agent MCP to call, so they get the snapshot itself.
 * Nobody watches their input, so this does not clutter a terminal the way it would in a pane.
 */
export async function promptWithMemorySnapshot(root: string, prompt: string, store: Reader = memoryStore): Promise<{ prompt: string; memory: LoadedMemory }> {
  const memory = await loadMemoryContext(root, prompt, undefined, store)
  return { prompt: `${memory.text}\n\n# Current user task\n${prompt}`, memory }
}

/** Terminal panes read memory through MCP; it is never pasted into their input. Follow-ups stay verbatim. */
export function promptWithMemory(prompt: string, firstTask = true): string {
  const swarmMessage = /^\[(?:Swarm message\b|\d+ swarm messages\b)/i.test(prompt)
  return firstTask && !swarmMessage && !prompt.includes(SWARM_MEMORY_HINT) ? `${MEMORY_REMINDER}\n${prompt}` : prompt
}
