import { taskNoteSlug } from '../../shared/features/memory'
import { resolve } from 'node:path'
import type { McpToolDef, McpToolHandler } from './mcp-tools'
import { memoryStore, type MemoryStore } from './memory'
import { workspaceOfPane, type PaneWorkspace } from './workspace-of'
import { loadMemoryContext } from './memory-context'
import { swarmMemoryScope, type SwarmMemoryScope } from './swarm-memory'

const SLUG = { type: 'string', description: 'Note slug, e.g. architecture or tasks/task-id.' }
const TEXT = { type: 'string', description: 'Concise markdown. Link related notes with [[slug]].' }

/**
 * Every read lands in the reader's conversation and is re-read on each of its later turns. A swarm's mission board
 * grew to 57 KB in one run and members read it 13-16 times each, so long notes come back as their start (plan,
 * contracts) and their latest part (recent status) unless the reader asks for all of it.
 */
export const READ_CHARS = 12_000
/** One appended entry; the board is a log of short status lines, not a place for logs or code. */
export const APPEND_CHARS = 1_500

/** A long note's first 4k and last 8k characters, with what was left out in between. */
export function clipNote(body: string, max = READ_CHARS): string {
  if (body.length <= max) return body
  const head = Math.round(max / 3)
  const tail = max - head
  const omitted = body.length - head - tail
  return `${body.slice(0, head)}\n\n[… ${omitted} characters in the middle omitted. Use memory_search for a topic, or memory_read with full: true for everything.]\n\n${body.slice(-tail)}`
}

export const MEMORY_TOOLS: McpToolDef[] = [
  {
    name: 'memory_context',
    description: 'Read current assignment Memory, including relevant task, board and prerequisite notes. Pass a version already visible in this conversation to check for changes without repeating excerpts. Use memory_read for details.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional topic. Omit for your active assignment.' },
        known_version: { type: 'string', description: 'Optional Memory version whose excerpts you still have. Omit to receive the full current snapshot.' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'memory_list',
    description: 'List shared project memory titles, slugs and kinds. Search memory before exploring from scratch, then read relevant notes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'memory_search',
    description: 'Search shared project memory before exploring from scratch. Matches all query tokens in titles, tags or body; returns ranked snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to find in shared memory.' },
        limit: { type: 'integer', minimum: 0, description: 'Maximum results, default 20.' }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'memory_read',
    description: 'Read a shared memory note found by search or a [[slug]] link. Use existing findings before investigating the project again. ' +
      `A note longer than ${READ_CHARS} characters comes back as its start and its latest part; pass full: true only when you need all of it.`,
    inputSchema: {
      type: 'object',
      properties: { slug: SLUG, full: { type: 'boolean', description: 'Return the whole note even when it is long.' } },
      required: ['slug'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'memory_write',
    description: 'Create or replace a shared memory note with durable findings, decisions or gotchas. Read before replacing; keep notes concise and link related notes with [[slug]].',
    inputSchema: {
      type: 'object',
      properties: {
        slug: SLUG, body: TEXT,
        title: { type: 'string', description: 'Optional display title.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional searchable tags.' }
      },
      required: ['slug', 'body'],
      additionalProperties: false
    }
  },
  {
    name: 'memory_append',
    description: 'Append a concise durable finding to shared memory, creating the note if needed. Entries are stamped with author and time. Link related notes with [[slug]].',
    inputSchema: { type: 'object', properties: { slug: SLUG, text: TEXT }, required: ['slug', 'text'], additionalProperties: false }
  },
  {
    name: 'task_note',
    description: 'Record durable findings about your board task in its knowledge note. Defaults to your current task; keep entries concise and link related memory with [[slug]]. Entries include author and time.',
    inputSchema: {
      type: 'object',
      properties: {
        text: TEXT,
        task_id: { type: 'string', description: 'Optional board task id; defaults to the calling pane\'s task.' }
      },
      required: ['text'],
      additionalProperties: false
    }
  }
]

function requiredString(args: Record<string, unknown>, key: string): string {
  if (typeof args[key] !== 'string') throw new Error(`${key} must be a string`)
  return args[key] as string
}

export function createMemoryToolHandler(services: {
  workspace: (paneId: string) => Promise<PaneWorkspace | null>
  store: Pick<MemoryStore, 'list' | 'read' | 'write' | 'append' | 'search' | 'contextBatch'>
  scope: (paneId: string) => SwarmMemoryScope | undefined
} = { workspace: workspaceOfPane, store: memoryStore, scope: swarmMemoryScope }): McpToolHandler {
  const { workspace: findWorkspace, store: memoryStore, scope: scopeForPane } = services
  return async (_ctx, paneId, name, args) => {
    if (!MEMORY_TOOLS.some((tool) => tool.name === name)) return null
    try {
      // Keep the caller's assignment even if it is released while the saved workspace is loading.
      const candidate = scopeForPane(paneId)
      const workspace = await findWorkspace(paneId)
      if (!workspace) return { text: 'The calling pane is not in any workspace. Open a workspace to use shared memory.', isError: true }
      const { root, pane, author } = workspace
      const pathKey = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
      const scope = candidate && pathKey(candidate.root) === pathKey(root) ? candidate : undefined
      const activeTaskId = scope ? scope.taskId : pane.taskId
      switch (name) {
        case 'memory_context': {
          // The renderer tags grid panes before swarm:start. This also covers a handshake before the first lease.
          if (args._initialize === true && (scope || pane.swarmId)) return { text: 'Swarm assignment Memory is available through memory_context().' }
          if (args.query !== undefined && typeof args.query !== 'string') throw new Error('query must be a string')
          const context = await loadMemoryContext(root, args.query as string | undefined ?? scope?.query, activeTaskId,
            memoryStore, scope ? [scope.boardSlug, ...scope.prerequisites.map(taskNoteSlug)] : [],
            { session: typeof args._session === 'string' ? args._session : undefined, reviewing: scope?.reviewing })
          if (context.version && context.version === args.known_version) return { text: `Memory version ${context.version} is current for this assignment.` }
          return { text: context.text, isError: context.status === 'unavailable' }
        }
        case 'memory_list': {
          const notes = await memoryStore.list(root)
          return { text: notes.length ? notes.map((note) => `- [[${note.slug}]] (${note.kind}) ${note.title}`).join('\n') : 'No shared memory notes yet.' }
        }
        case 'memory_search': {
          if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 0)) {
            throw new Error('limit must be a non-negative integer')
          }
          const hits = await memoryStore.search(root, requiredString(args, 'query'), args.limit as number | undefined)
          return { text: hits.length ? hits.map((hit) => `- [[${hit.slug}]] (${hit.kind}) ${hit.title}\n  ${hit.snippet}`).join('\n') : 'No matching memory notes.' }
        }
        case 'memory_read': {
          const slug = requiredString(args, 'slug')
          const note = await memoryStore.read(root, slug)
          return note
            ? { text: `${note.title} — [[${slug}]] (${note.kind})${note.tags.length ? `\nTags: ${note.tags.join(', ')}` : ''}\n\n${args.full === true ? note.body : clipNote(note.body)}` }
            : { text: `Memory note [[${slug}]] does not exist.`, isError: true }
        }
        case 'memory_write': {
          if (args.title !== undefined && typeof args.title !== 'string') throw new Error('title must be a string')
          if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== 'string'))) {
            throw new Error('tags must be an array of strings')
          }
          const note = await memoryStore.write(root, requiredString(args, 'slug'), {
            body: requiredString(args, 'body'), title: args.title as string | undefined, tags: args.tags as string[] | undefined
          })
          return { text: `Saved [[${note.slug}]]: ${note.title}` }
        }
        case 'memory_append':
        case 'task_note': {
          const text = requiredString(args, 'text')
          if (!text.trim()) throw new Error('text cannot be empty')
          if (text.length > APPEND_CHARS) {
            return {
              text: `Entries are limited to ${APPEND_CHARS} characters (this one has ${text.length}): every teammate re-reads them. ` +
                'Write the gist (status, decision, file paths) and put long content in a file or a separate note linked with [[slug]].',
              isError: true
            }
          }
          if (args.task_id !== undefined && typeof args.task_id !== 'string') throw new Error('task_id must be a string')
          const taskId = args.task_id ?? activeTaskId
          if (name === 'task_note' && !taskId) {
            return { text: 'No task_id was provided and the calling pane has no active task. Pass task_id or use memory_append.', isError: true }
          }
          const slug = name === 'task_note' ? taskNoteSlug(taskId as string) : requiredString(args, 'slug')
          const timestamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
          const note = await memoryStore.append(root, slug, `**${author}  ${timestamp} UTC**\n\n${text}`)
          return { text: `Appended to [[${note.slug}]]: ${note.title}` }
        }
      }
      return null
    } catch (error) {
      return { text: `Memory error: ${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }
}

export const handleMemoryTool = createMemoryToolHandler()
