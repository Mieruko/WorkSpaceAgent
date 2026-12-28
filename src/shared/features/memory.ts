/**
 * window.api.memory — shared project memory, implemented in src/preload/features/memory.ts.
 *
 * Every workspace keeps its memory as plain markdown under `<workspace>/.wsa/memory/`, so it is committed with the
 * code and readable by people. Notes link to each other with [[slug]]. Each board task has a knowledge note at
 * `tasks/<taskId>` where agents record what they find while working on it. Agents read and write the same notes
 * through the workspace_agent MCP tools (memory_* and task_note), and the Memory view shows them to the user.
 */

/** Folder under the workspace root that holds the notes. */
export const MEMORY_DIR = '.wsa/memory'

export type MemoryNoteKind = 'note' | 'task'

export interface MemoryNoteMeta {
  /** File name without `.md`, relative to MEMORY_DIR: `architecture`, or `tasks/<taskId>` for task knowledge. */
  slug: string
  /** From the front matter, else the first `# heading`, else the slug. */
  title: string
  tags: string[]
  kind: MemoryNoteKind
  /** Slugs this note links to with [[slug]] (deduplicated, in order of appearance). */
  links: string[]
  updatedAt: number
  size: number
}

export interface MemoryNote extends MemoryNoteMeta {
  /** Markdown body without the front matter. */
  body: string
}

export interface MemoryWriteInput {
  title?: string
  tags?: string[]
  body: string
}

export interface MemorySearchHit {
  slug: string
  title: string
  kind: MemoryNoteKind
  /** A line or two around the best match. */
  snippet: string
  score: number
}

export interface MemoryGraph {
  nodes: Array<{ slug: string; title: string; kind: MemoryNoteKind }>
  /** Links between existing notes; links to missing notes are left out. */
  edges: Array<{ from: string; to: string }>
}

/** Fired when notes under a workspace root change, whoever changed them (the UI, an agent, git, an editor). */
export type MemoryEvent = { type: 'changed'; root: string; slugs: string[] }

export interface MemoryApi {
  /** `root` is always the workspace folder (Workspace.path). */
  list: (root: string) => Promise<MemoryNoteMeta[]>
  read: (root: string, slug: string) => Promise<MemoryNote | null>
  /** Creates or replaces a note. */
  write: (root: string, slug: string, input: MemoryWriteInput) => Promise<MemoryNoteMeta>
  /** Appends a paragraph to a note, creating it when missing. */
  append: (root: string, slug: string, text: string) => Promise<MemoryNoteMeta>
  remove: (root: string, slug: string) => Promise<void>
  search: (root: string, query: string, limit?: number) => Promise<MemorySearchHit[]>
  backlinks: (root: string, slug: string) => Promise<MemoryNoteMeta[]>
  graph: (root: string) => Promise<MemoryGraph>
  onEvent: (cb: (event: MemoryEvent) => void) => () => void
}

// ---------- pure helpers shared by main, renderer and tests ----------

/** The list already contains all the links. Build a graph from that same snapshot. */
export function memoryGraph(notes: MemoryNoteMeta[]): MemoryGraph {
  const existing = new Set(notes.map((note) => note.slug))
  return {
    nodes: notes.map(({ slug, title, kind }) => ({ slug, title, kind })),
    edges: notes.flatMap((note) => note.links.filter((link) => existing.has(link)).map((to) => ({ from: note.slug, to })))
  }
}

const NOTE_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const TASK_SLUG = /^tasks\/[A-Za-z0-9_-]{1,64}$/
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** Plain notes are lowercase kebab-case; task knowledge lives under `tasks/`. Nothing else is accepted. */
export function isValidSlug(slug: string): boolean {
  return (NOTE_SLUG.test(slug) || TASK_SLUG.test(slug)) && !DEVICE_NAME.test(slug.split('/').pop()!)
}

export function taskNoteSlug(taskId: string): string {
  return `tasks/${taskId}`
}

export function kindOf(slug: string): MemoryNoteKind {
  return slug.startsWith('tasks/') ? 'task' : 'note'
}

/** "Auth flow & tokens" → "auth-flow-tokens". Returns '' when nothing usable is left. */
export function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
}

/** Slugs referenced as [[slug]] or [[slug|label]], deduplicated, in order of appearance. */
export function parseLinks(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(/\[\[([^\[\]|\n]{1,100})(?:\|[^\[\]\n]{0,200})?\]\]/g)) {
    const slug = m[1].trim()
    if (isValidSlug(slug) && !out.includes(slug)) out.push(slug)
  }
  return out
}
