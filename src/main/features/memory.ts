import { randomUUID } from 'node:crypto'
import { promises as fs, watch, type FSWatcher } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  MEMORY_DIR, isValidSlug, kindOf, parseLinks, memoryGraph,
  type MemoryEvent, type MemoryGraph, type MemoryNote, type MemoryNoteMeta,
  type MemorySearchHit, type MemoryWriteInput
} from '../../shared/features/memory'
import type { PersistedState } from '../../shared/types'
import type { MainContext } from '../context'

export const MAX_NOTE_BYTES = 256 * 1024

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'
const pathKey = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const samePath = (a: string, b: string): boolean =>
  pathKey(a) === pathKey(b)

function validateRoot(root: string): void {
  if (typeof root === 'string' && /^[\\/]{2}/.test(root)) throw new Error('Memory root must be local; UNC/network paths are not supported')
  if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('Memory root must be an absolute existing directory')
}

function inside(base: string, target: string): boolean {
  const path = relative(base, target)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}

function validateSlug(slug: string): void {
  if (typeof slug !== 'string' || !isValidSlug(slug)) throw new Error('Invalid memory slug')
}

function scalar(value: string): string {
  const text = value.trim()
  if (text.startsWith('"')) {
    try { return String(JSON.parse(text)) } catch { return text }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
  return text
}

function parseNote(slug: string, source: string): Pick<MemoryNote, 'title' | 'tags' | 'body'> {
  let body = source
  let title = ''
  let tags: string[] = []
  const front = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  if (front) {
    body = source.slice(front[0].length)
    for (const line of front[1].split(/\r?\n/)) {
      const field = /^(title|tags):\s*(.*)$/.exec(line)
      if (!field) continue
      if (field[1] === 'title') title = scalar(field[2])
      else if (field[2].startsWith('[') && field[2].endsWith(']')) {
        const values = field[2].slice(1, -1).match(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,\s"'][^,]*/g) ?? []
        tags = values.map(scalar)
      }
    }
  }
  title ||= /^#\s+(.+?)\s*#*\s*$/m.exec(body)?.[1]?.trim() || slug
  return { title, tags, body }
}

function meta({ body: _body, ...note }: MemoryNote): MemoryNoteMeta {
  return note
}

type Match = Pick<MemorySearchHit, 'slug' | 'score'>

function searchable(note: MemoryNote) {
  return { title: note.title.toLowerCase(), tags: note.tags.join(' ').toLowerCase(), body: note.body.toLowerCase() }
}

function tokenScore(note: ReturnType<typeof searchable>, token: string): number {
  return (note.title.includes(token) ? 10 : 0) + (note.tags.includes(token) ? 4 : 0) + (note.body.includes(token) ? 1 : 0)
}

function compareHits(a: Match, b: Match): number {
  return b.score - a.score || a.slug.localeCompare(b.slug)
}

interface ContextBatch {
  notes: MemoryNoteMeta[]
  hits: Match[][]
  read: (slug: string) => Promise<MemoryNote | null>
}

interface RootInfo {
  root: string
  base: string
}

interface StoredNote {
  note: MemoryNote
  source: string
}

interface WatchedRoot {
  watcher?: FSWatcher
  path?: string
  timer?: NodeJS.Timeout
  slugs: Set<string>
}

/** Plain markdown storage, with per-note queues shared by IPC and MCP callers. */
export class MemoryStore {
  private queues = new Map<string, Promise<unknown>>()
  private watched = new Map<string, WatchedRoot>()
  private cache = new Map<string, StoredNote & { ctimeMs: number; ino: number }>()
  private disposed = false

  constructor(private onChange?: (event: MemoryEvent) => void) {}

  private async rootInfo(root: string): Promise<RootInfo> {
    validateRoot(root)
    const normalized = resolve(root)
    const realRoot = await fs.realpath(normalized)
    validateRoot(realRoot)
    if (!(await fs.stat(realRoot)).isDirectory()) throw new Error('Memory root must be an absolute existing directory')
    const info = { root: normalized, base: resolve(realRoot, MEMORY_DIR) }
    // The memory boundary itself cannot be redirected by a .wsa or memory symlink.
    await this.checkPath(dirname(info.base), dirname(info.base))
    await this.checkPath(info.base, info.base)
    await this.ensureWatcher(info)
    return info
  }

  private async checkPath(base: string, path: string): Promise<boolean> {
    if (!inside(base, resolve(path))) throw new Error('Memory path escapes the memory directory')
    try {
      await fs.lstat(path)
    } catch (error) {
      if (missing(error)) return false
      throw error
    }
    // lstat first also rejects dangling symlinks instead of treating them as absent.
    const real = await fs.realpath(path)
    if (!inside(base, real)) throw new Error('Memory path escapes the memory directory through a symlink')
    return true
  }

  private async notePath(info: RootInfo, slug: string, create = false): Promise<string> {
    validateSlug(slug)
    for (const path of [dirname(info.base), info.base, ...(slug.startsWith('tasks/') ? [join(info.base, 'tasks')] : [])]) {
      const boundary = path === dirname(info.base) ? path : info.base
      if (!(await this.checkPath(boundary, path)) && create) {
        try { await fs.mkdir(path) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        await this.checkPath(boundary, path)
      }
    }
    const path = resolve(info.base, `${slug}.md`)
    await this.checkPath(info.base, path)
    if (create) await this.ensureWatcher(info)
    return path
  }

  private async readNote(info: RootInfo, slug: string): Promise<MemoryNote | null> {
    return (await this.readStoredNote(info, slug))?.note ?? null
  }

  private async readStoredNote(info: RootInfo, slug: string): Promise<StoredNote | null> {
    const path = await this.notePath(info, slug)
    const key = pathKey(path)
    let current
    try { current = await fs.stat(path) } catch (error) {
      this.cache.delete(key)
      if (missing(error)) return null
      throw error
    }
    if (!current.isFile()) throw new Error('Memory note must be a regular file')
    if (current.size > MAX_NOTE_BYTES) throw new Error('Memory note exceeds 256 KB')
    const cached = this.cache.get(key)
    // Editors can replace a file or restore its mtime without changing the size.
    if (cached && cached.ino === current.ino && cached.ctimeMs === current.ctimeMs &&
        cached.note.updatedAt === current.mtimeMs && cached.note.size === current.size) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return { source: cached.source, note: { ...cached.note, tags: [...cached.note.tags], links: [...cached.note.links] } }
    }
    this.cache.delete(key)
    let handle
    try { handle = await fs.open(path, 'r') } catch (error) {
      if (missing(error)) return null
      throw error
    }
    try {
      await this.checkPath(info.base, path)
      const stat = await handle.stat()
      if (!stat.isFile()) throw new Error('Memory note must be a regular file')
      if (stat.size > MAX_NOTE_BYTES) throw new Error('Memory note exceeds 256 KB')
      const buffer = Buffer.alloc(stat.size + 1)
      let size = 0
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
        if (!bytesRead) break
        size += bytesRead
      }
      if (size > MAX_NOTE_BYTES) throw new Error('Memory note exceeds 256 KB')
      if (size > stat.size) throw new Error('Memory note changed while reading')
      const source = buffer.subarray(0, size).toString('utf8')
      const note = parseNote(slug, source)
      const parsed = { slug, ...note, kind: kindOf(slug), links: parseLinks(note.body), updatedAt: stat.mtimeMs, size }
      if (size === stat.size) {
        this.cache.set(key, { ctimeMs: stat.ctimeMs, ino: stat.ino, source, note: { ...parsed, tags: [...parsed.tags], links: [...parsed.links] } })
        if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!)
      }
      return { source, note: parsed }
    } finally {
      await handle.close()
    }
  }

  private async mutation<T>(root: string, slug: string, run: (info: RootInfo) => Promise<T>): Promise<T> {
    validateSlug(slug)
    const info = await this.rootInfo(root)
    const path = `${info.base}/${slug}`
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(() => run(info))
    this.queues.set(key, next)
    try { return await next } finally {
      if (this.queues.get(key) === next) this.queues.delete(key)
    }
  }

  private async writeNote(info: RootInfo, slug: string, input: MemoryWriteInput): Promise<MemoryNoteMeta> {
    if (!input || typeof input.body !== 'string' ||
      (input.title !== undefined && typeof input.title !== 'string') ||
      (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some((tag) => typeof tag !== 'string')))) {
      throw new Error('Memory write requires a body, optional title and string tags')
    }
    const fields: string[] = []
    if (input.title !== undefined) fields.push(`title: ${JSON.stringify(input.title)}`)
    fields.push(`tags: ${JSON.stringify(input.tags ?? [])}`)
    const source = `---\n${fields.join('\n')}\n---\n${input.body}`
    return this.writeSource(info, slug, source)
  }

  private async writeSource(info: RootInfo, slug: string, source: string): Promise<MemoryNoteMeta> {
    if (Buffer.byteLength(source, 'utf8') > MAX_NOTE_BYTES) throw new Error('Memory note exceeds 256 KB')
    const path = await this.notePath(info, slug, true)
    const temporary = join(dirname(path), `.memory-${randomUUID()}.tmp`)
    await this.checkPath(info.base, temporary)
    try {
      await fs.writeFile(temporary, source, { encoding: 'utf8', flag: 'wx' })
      for (let attempt = 0; ; attempt++) {
        await this.notePath(info, slug)
        await this.checkPath(info.base, temporary)
        try {
          await fs.rename(temporary, path)
          break
        } catch (error) {
          if (process.platform !== 'win32' || attempt >= 3 ||
            !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          await delay(25 * (attempt + 1))
        }
      }
      this.cache.delete(pathKey(path))
    } finally {
      // Revalidate before cleanup too, in case a parent was replaced externally.
      if (await this.checkPath(info.base, temporary)) await fs.unlink(temporary)
    }
    const note = await this.readNote(info, slug)
    if (!note) throw new Error('Memory note disappeared after writing')
    this.changed(info.root, [slug])
    return meta(note)
  }

  async list(root: string): Promise<MemoryNoteMeta[]> {
    return (await this.notes(await this.rootInfo(root))).map(meta)
  }

  private async notes(info: RootInfo): Promise<MemoryNote[]> {
    const slugs: string[] = []
    for (const prefix of ['', 'tasks/']) {
      const directory = prefix ? join(info.base, 'tasks') : info.base
      try {
        if (!(await this.checkPath(info.base, directory))) continue
        for (const entry of await fs.readdir(directory)) {
          if (!entry.endsWith('.md')) continue
          const slug = prefix + entry.slice(0, -3)
          if (isValidSlug(slug)) slugs.push(slug)
        }
      } catch {
        // An inaccessible directory must not hide the other notes.
      }
    }
    // Keep reads bounded and preserve slug order regardless of completion order.
    slugs.sort()
    const notes: MemoryNote[] = []
    for (let i = 0; i < slugs.length; i += 8) {
      const batch = await Promise.all(slugs.slice(i, i + 8).map((slug) => this.readNote(info, slug).catch(() => null)))
      // Bad entries are skipped here. Direct reads still report the error.
      for (const note of batch) if (note) notes.push(note)
    }
    return notes
  }

  async read(root: string, slug: string, snapshot?: { root: string; notes: ReadonlyMap<string, MemoryNote> }): Promise<MemoryNote | null> {
    validateSlug(slug)
    if (snapshot?.root === root) return snapshot.notes.get(slug) ?? null
    return this.readNote(await this.rootInfo(root), slug)
  }

  async write(root: string, slug: string, input: MemoryWriteInput): Promise<MemoryNoteMeta> {
    return this.mutation(root, slug, (info) => this.writeNote(info, slug, input))
  }

  /** Read and replace under the same per-note queue, preserving concurrent agent appends. */
  async update(root: string, slug: string, transform: (note: MemoryNote | null) => MemoryWriteInput): Promise<MemoryNoteMeta> {
    return this.mutation(root, slug, async (info) => this.writeNote(info, slug, transform(await this.readNote(info, slug))))
  }

  async append(root: string, slug: string, text: string): Promise<MemoryNoteMeta> {
    if (typeof text !== 'string') throw new Error('Memory append requires text')
    return this.mutation(root, slug, async (info) => {
      const existing = await this.readStoredNote(info, slug)
      if (!existing) {
        const title = kindOf(slug) === 'task'
          ? `Task ${slug.slice(6)} knowledge`
          : slug.replace(/-/g, ' ').replace(/^./, (letter) => letter.toUpperCase())
        return this.writeNote(info, slug, { title, tags: [], body: text })
      }
      const newline = existing.source.includes('\r\n') ? '\r\n' : '\n'
      const separator = /(?:\r?\n){2}$/.test(existing.note.body) ? '' : /\r?\n$/.test(existing.note.body) ? newline : newline.repeat(2)
      return this.writeSource(info, slug, existing.source + separator + text.replace(/\r?\n/g, newline))
    })
  }

  async remove(root: string, slug: string): Promise<void> {
    return this.mutation(root, slug, async (info) => {
      const path = await this.notePath(info, slug)
      try { await fs.unlink(path) } catch (error) {
        if (!missing(error)) throw error
      }
      this.cache.delete(pathKey(path))
      this.changed(info.root, [slug])
    })
  }

  /** One snapshot for the index, independent per-keyword rankings and excerpts. */
  async contextBatch(root: string, tokens: string[], limit: number): Promise<ContextBatch> {
    const notes = await this.notes(await this.rootInfo(root))
    const hits = tokens.map((): Match[] => [])
    if (tokens.length) {
      for (const note of notes) {
        const fields = searchable(note)
        tokens.forEach((token, i) => {
          const score = tokenScore(fields, token)
          if (score) hits[i].push({ slug: note.slug, score })
        })
      }
    }
    const snapshot = { root, notes: new Map(notes.map((note) => [note.slug, note])) }
    return {
      notes: notes.map(meta),
      hits: hits.map((list) => list.sort(compareHits).slice(0, limit)),
      read: (slug) => this.read(root, slug, snapshot)
    }
  }

  async search(root: string, query: string, limit = 20): Promise<MemorySearchHit[]> {
    const info = await this.rootInfo(root)
    if (typeof query !== 'string') throw new Error('Memory search requires a query')
    if (!Number.isFinite(limit) || limit < 0) throw new Error('Memory search limit must be a non-negative number')
    const tokens = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
    if (!tokens.length || !limit) return []
    const hits: MemorySearchHit[] = []
    for (const note of await this.notes(info)) {
      const fields = searchable(note)
      const scores = tokens.map((token) => tokenScore(fields, token))
      if (scores.includes(0)) continue
      const score = scores.reduce((sum, value) => sum + value, 0)
      const positions = tokens.map((token) => fields.body.indexOf(token)).filter((index) => index >= 0)
      const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 80)
      const snippet = (start ? '…' : '') + note.body.slice(start, start + 220).replace(/\s+/g, ' ').trim() +
        (note.body.length > start + 220 ? '…' : '')
      hits.push({ slug: note.slug, title: note.title, kind: note.kind, snippet, score })
    }
    return hits.sort(compareHits).slice(0, Math.floor(limit))
  }

  async backlinks(root: string, slug: string): Promise<MemoryNoteMeta[]> {
    validateSlug(slug)
    return (await this.list(root)).filter((note) => note.links.includes(slug))
  }

  async graph(root: string): Promise<MemoryGraph> {
    return memoryGraph(await this.list(root))
  }

  private changed(root: string, slugs: string[]): void {
    if (!this.onChange || this.disposed) return
    const key = pathKey(root)
    let state = this.watched.get(key)
    if (!state) {
      state = { slugs: new Set() }
      this.watched.set(key, state)
    }
    for (const slug of slugs) state.slugs.add(slug)
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = undefined
      const changed = [...state.slugs].sort()
      state.slugs.clear()
      this.onChange?.({ type: 'changed', root, slugs: changed })
    }, 150)
    state.timer.unref()
  }

  private async ensureWatcher(info: RootInfo): Promise<void> {
    if (this.disposed) return
    const key = pathKey(info.root)
    let state = this.watched.get(key)
    if (!state) {
      state = { slugs: new Set() }
      this.watched.set(key, state)
    }
    // Ancestors only need direct child events until the memory directory exists.
    let path = info.base
    while (!(await this.checkPath(path, path))) path = dirname(path)
    if (this.disposed || (state.watcher && state.path && samePath(state.path, path))) return
    state.watcher?.close()
    state.watcher = undefined
    state.path = path
    try {
      const watchedPath = path
      const watcher = watch(path, { recursive: samePath(path, info.base) }, (_event, filename) => {
        const target = filename ? resolve(watchedPath, filename.toString()) : info.base
        if (!inside(info.base, target) && !inside(target, info.base)) return
        const name = relative(info.base, target).split(sep).join('/')
        const slug = name.endsWith('.md') ? name.slice(0, -3) : ''
        if (slug && isValidSlug(slug)) {
          this.invalidate(info.base, slug)
          this.changed(info.root, [slug])
        } else if (!filename || !name || name === 'tasks' || inside(target, info.base)) {
          this.invalidate(info.base)
          this.changed(info.root, [])
        } else return
        void this.rootInfo(info.root).catch(() => {})
      })
      watcher.unref()
      watcher.on('error', () => {
        watcher.close()
        if (state.watcher === watcher) {
          state.watcher = undefined
          this.invalidate(info.base)
          this.changed(info.root, [])
          void this.rootInfo(info.root).catch(() => {})
        }
      })
      state.watcher = watcher
    } catch {
      // Unsupported watching or a removed directory must not prevent note access.
    }
  }

  private invalidate(base: string, slug?: string): void {
    if (slug) this.cache.delete(pathKey(join(base, `${slug}.md`)))
    else for (const path of this.cache.keys()) {
      if (inside(pathKey(base), path)) this.cache.delete(path)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const state of this.watched.values()) {
      state.watcher?.close()
      if (state.timer) clearTimeout(state.timer)
    }
    this.watched.clear()
    this.cache.clear()
  }
}

export let memoryStore = new MemoryStore()

type StateReader = () => Promise<Partial<PersistedState>>
const readState: StateReader = async () => (await import('../persistence')).loadState()

/** Validate renderer roots before dispatch, without importing Electron in store tests. */
export function memoryHandlers(store: MemoryStore, loadState: StateReader = readState, pause: (ms: number) => Promise<unknown> = delay) {
  const checked = <Args extends unknown[], Result>(run: (root: string, ...args: Args) => Result) =>
    async (_event: unknown, root: string, ...args: Args): Promise<Awaited<Result>> => {
      validateRoot(root)
      for (let attempt = 0; ; attempt++) {
        const state = await loadState()
        if (state.workspaces?.some((workspace) => samePath(workspace.path, root))) break
        // A just-added workspace may still be waiting for the renderer's delayed save.
        if (attempt >= 4) throw new Error('Memory root is not a saved workspace')
        await pause(500)
      }
      return await run(root, ...args)
    }
  return {
    'memory:list': checked(store.list.bind(store)),
    'memory:read': checked((root, slug: string) => store.read(root, slug)),
    'memory:write': checked(store.write.bind(store)),
    'memory:append': checked(store.append.bind(store)),
    'memory:remove': checked(store.remove.bind(store)),
    'memory:search': checked(store.search.bind(store)),
    'memory:backlinks': checked(store.backlinks.bind(store)),
    'memory:graph': checked(store.graph.bind(store))
  }
}

export function register(ctx: MainContext): void {
  // Keep Electron out of the filesystem store so node:test can exercise it directly.
  const { app, ipcMain } = require('electron') as typeof import('electron')
  memoryStore.dispose()
  memoryStore = new MemoryStore((event) => ctx.send('memory:event', event))
  for (const [channel, handler] of Object.entries(memoryHandlers(memoryStore))) ipcMain.handle(channel, handler)
  app.on('before-quit', () => memoryStore.dispose())
}
