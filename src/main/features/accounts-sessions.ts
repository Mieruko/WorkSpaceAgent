import { createReadStream, readdirSync, statSync } from 'fs'
import { cp, copyFile, mkdir, open, readdir, readFile, stat, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'

/**
 * Where the agent CLIs keep a session, checked on disk:
 *  - Claude Code: <config>/projects/<cwd with every non-alphanumeric char as "-">/<sessionId>.jsonl,
 *    plus an optional <sessionId>/ folder (subagents, tool results). Folder names longer than
 *    200 chars are cut to 200 and get "-<hash>" appended.
 *  - Codex: <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl whose first line is
 *    {"type":"session_meta","payload":{"id","cwd",…}}.
 */
export interface FoundSession {
  sessionId: string
  /** The transcript file. */
  file: string
  /** Folder holding extra files of the session, copied along with it. */
  extraDir?: string
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const isWindows = process.platform === 'win32'
/** Clock skew allowance between our "pane started" time and file times. */
const SLACK_MS = 5_000

const sameName = (a: string, b: string): boolean => (isWindows ? a.toLowerCase() === b.toLowerCase() : a === b)

export function claudeProjectFolder(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

/** Exact transcript lookup, including Claude's hashed folders for very long paths. */
export function claudeSessionExists(configDir: string, cwd: string, sessionId: string): boolean {
  return claudeSessionFile(configDir, cwd, sessionId) !== undefined
}

/** The transcript of a known Claude session; undefined until Claude has written it. */
export function claudeSessionFile(configDir: string, cwd: string, sessionId: string): string | undefined {
  if (UUID.exec(sessionId)?.[0] !== sessionId) return undefined
  const root = join(configDir, 'projects')
  const folder = claudeProjectFolder(cwd)
  try {
    const dirs = folder.length > 200
      ? readdirSync(root).filter((name) => name.toLowerCase().startsWith(`${folder.slice(0, 200)}-`.toLowerCase()))
      : [folder]
    for (const dir of dirs) {
      const file = join(root, dir, `${sessionId}.jsonl`)
      try { if (statSync(file).isFile()) return file } catch { /* not in this folder */ }
    }
  } catch { /* no projects folder yet */ }
  return undefined
}

/** The rollout of a known Codex session: its file name ends with the session id. Newest day folders first. */
export async function codexRolloutFile(home: string, sessionId: string): Promise<string | undefined> {
  if (UUID.exec(sessionId)?.[0] !== sessionId) return undefined
  const suffix = `-${sessionId}.jsonl`.toLowerCase()
  for (const dir of await codexDayDirs(home)) {
    const hit = (await listDir(dir)).find((entry) => entry.toLowerCase().endsWith(suffix))
    if (hit) return join(dir, hit)
  }
  return undefined
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => resolve(p).replace(/[\\/]+$/, '').replace(/\\/g, '/')
  return sameName(norm(a), norm(b))
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

async function mtimeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return 0
  }
}

/** Use the pane's exact session when known. Test shells can fall back to the newest transcript. */
export async function findClaudeSession(configDir: string, cwd: string, since: number, sessionId?: string): Promise<FoundSession | null> {
  if (sessionId !== undefined) {
    const file = claudeSessionFile(configDir, cwd, sessionId)
    return file ? claudeTranscript(file, sessionId) : null
  }
  const projects = join(configDir, 'projects')
  const folder = claudeProjectFolder(cwd)
  const long = folder.length > 200 ? `${folder.slice(0, 200)}-` : null
  const dirs = (await listDir(projects)).filter((name) =>
    long ? name.toLowerCase().startsWith(long.toLowerCase()) : sameName(name, folder)
  )
  let best: { file: string; sessionId: string; mtime: number } | null = null
  for (const name of dirs) {
    const dir = join(projects, name)
    for (const entry of await listDir(dir)) {
      const m = /^([0-9a-f-]{36})\.jsonl$/i.exec(entry)
      if (!m || !UUID.test(m[1])) continue
      const file = join(dir, entry)
      const mtime = await mtimeOf(file)
      if (mtime < since - SLACK_MS) continue
      if (!best || mtime > best.mtime) best = { file, sessionId: m[1], mtime }
    }
  }
  if (!best) return null
  return claudeTranscript(best.file, best.sessionId)
}

async function claudeTranscript(file: string, sessionId: string): Promise<FoundSession> {
  const extraDir = join(dirname(file), sessionId)
  const hasExtra = await stat(extraDir).then((s) => s.isDirectory()).catch(() => false)
  return { sessionId, file, extraDir: hasExtra ? extraDir : undefined }
}

/** Whether the first `limit` bytes of a file contain `marker` (a session's first prompts are near its start). */
async function headContains(file: string, marker: string, limit = 512 * 1024): Promise<boolean> {
  try {
    const handle = await open(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min((await handle.stat()).size, limit))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      return buf.toString('utf8', 0, bytesRead).includes(marker)
    } finally { await handle.close() }
  } catch { return false }
}

/**
 * The session a pane continued in after its conversation was cleared (/clear, /new start a new session): the
 * newest transcript for `cwd`, written since `since`, whose first prompts contain `marker` (a unique line the
 * app put in the prompt it typed right after clearing).
 */
export async function findSessionByMarker(agent: 'claude' | 'codex', configDir: string, cwd: string, since: number, marker: string): Promise<FoundSession | null> {
  const candidates: { file: string; sessionId: string; mtime: number }[] = []
  if (agent === 'claude') {
    const projects = join(configDir, 'projects')
    const folder = claudeProjectFolder(cwd)
    const long = folder.length > 200 ? `${folder.slice(0, 200)}-` : null
    for (const name of await listDir(projects)) {
      if (long ? !name.toLowerCase().startsWith(long.toLowerCase()) : !sameName(name, folder)) continue
      for (const entry of await listDir(join(projects, name))) {
        const m = /^([0-9a-f-]{36})\.jsonl$/i.exec(entry)
        if (m && UUID.test(m[1])) candidates.push({ file: join(projects, name, entry), sessionId: m[1], mtime: 0 })
      }
    }
  } else {
    for (const dir of (await codexDayDirs(configDir)).slice(0, 3)) {
      for (const entry of await listDir(dir)) {
        const id = /^rollout-.*\.jsonl$/.test(entry) ? UUID.exec(entry)?.[0] : undefined
        if (id) candidates.push({ file: join(dir, entry), sessionId: id, mtime: 0 })
      }
    }
  }
  for (const c of candidates) c.mtime = await mtimeOf(c.file)
  const recent = candidates.filter((c) => c.mtime >= since - SLACK_MS).sort((a, b) => b.mtime - a.mtime)
  for (const c of recent) {
    if (agent === 'codex') {
      try {
        const meta = JSON.parse(await firstLine(c.file)) as { payload?: { cwd?: string; id?: string } }
        if (!meta.payload?.cwd || !samePath(meta.payload.cwd, cwd)) continue
        if (meta.payload.id) c.sessionId = meta.payload.id
      } catch { continue }
    }
    if (await headContains(c.file, marker)) return { sessionId: c.sessionId, file: c.file }
  }
  return null
}

/** First line of a file (Codex's session_meta line can be large: it holds the system prompt). */
async function firstLine(file: string, limit = 4 * 1024 * 1024): Promise<string> {
  return new Promise((done) => {
    let text = ''
    const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024, end: limit })
    stream.on('data', (chunk) => {
      text += chunk
      const nl = text.indexOf('\n')
      if (nl >= 0) {
        text = text.slice(0, nl)
        stream.destroy()
        done(text)
      }
    })
    stream.on('end', () => done(text))
    stream.on('error', () => done(''))
  })
}

/** Resumed rollouts stay in their original day folder, even when written today. */
async function codexDayDirs(home: string): Promise<string[]> {
  const root = join(home, 'sessions')
  const out: string[] = []
  const desc = (names: string[]): string[] => names.filter((n) => /^\d+$/.test(n)).sort().reverse()
  for (const y of desc(await listDir(root)))
    for (const m of desc(await listDir(join(root, y))))
      for (const d of desc(await listDir(join(root, y, m)))) {
        out.push(join(root, y, m, d))
      }
  return out
}

export interface CodexSessionMatch {
  excludeIds?: ReadonlySet<string>
  firstPrompt?: string
  /** Prompts belonging to other live panes must not be claimed by a timestamp fallback. */
  otherPrompts?: string[]
}

/** Read a bounded prefix: initial user turns precede potentially very large tool results. */
async function codexFirstPrompt(file: string): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min((await handle.stat()).size, 8 * 1024 * 1024))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    let fallback = ''
    for (const line of buf.toString('utf8', 0, bytesRead).split('\n')) {
      try {
        const row = JSON.parse(line)
        if (row.type === 'event_msg' && row.payload?.type === 'user_message' && typeof row.payload.message === 'string')
          return row.payload.message
        if (!fallback && row.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === 'user') {
          const text = (row.payload.content ?? []).map((part: { text?: string }) => part.text ?? '').join('\n')
          if (!/^\s*(# AGENTS\.md|<environment_context>|<INSTRUCTIONS>)/i.test(text)) fallback = text
        }
      } catch { /* A partially written line can be retried at the next discovery. */ }
    }
    return fallback
  } finally { await handle.close() }
}

/** /resume can select a rollout older than the pane. Require a unique history entry
 * matching this terminal's submit time, then verify its actual rollout and project. */
export async function submittedCodexSession(home: string, cwd: string, submitted: number): Promise<FoundSession | null> {
  const handle = await open(join(home, 'history.jsonl'), 'r')
  const ids = new Set<string>()
  try {
    const { size } = await handle.stat()
    const buf = Buffer.alloc(Math.min(size, 512 * 1024))
    const { bytesRead } = await handle.read(buf, 0, buf.length, size - buf.length)
    for (const line of buf.toString('utf8', 0, bytesRead).split('\n')) {
      try {
        const { ts, session_id: id } = JSON.parse(line)
        if (typeof ts === 'number' && Math.abs(ts * 1000 - submitted) <= 2000 &&
            typeof id === 'string' && UUID.exec(id)?.[0] === id) ids.add(id)
      } catch { /* Partial line at either end. */ }
    }
  } finally { await handle.close() }
  if (ids.size !== 1) return null
  const [sessionId] = ids
  const file = await codexRolloutFile(home, sessionId)
  if (!file || await mtimeOf(file) < submitted - SLACK_MS) return null
  const meta = JSON.parse(await firstLine(file))
  return meta.type === 'session_meta' && meta.payload?.id === sessionId &&
    typeof meta.payload.cwd === 'string' && samePath(meta.payload.cwd, cwd) ? { file, sessionId } : null
}

/** Without matching options, retain the account-switch lookup's newest-written behavior. */
export async function findCodexSession(home: string, cwd: string, since: number, match?: CodexSessionMatch): Promise<FoundSession | null> {
  const candidates: { file: string; mtime: number }[] = []
  for (const dir of await codexDayDirs(home)) {
    for (const entry of await listDir(dir)) {
      if (!/^rollout-.*\.jsonl$/.test(entry)) continue
      const file = join(dir, entry)
      const mtime = await mtimeOf(file)
      if (mtime >= since - SLACK_MS) candidates.push({ file, mtime })
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  const matches: { sessionId: string; file: string; created: number; promptMatch: boolean }[] = []
  for (const { file } of candidates) {
    try {
      const meta = JSON.parse(await firstLine(file)) as { type?: string; timestamp?: string; payload?: { id?: string; cwd?: string; timestamp?: string } }
      if (meta.type !== 'session_meta' || !meta.payload?.cwd || !samePath(meta.payload.cwd, cwd)) continue
      const sessionId = meta.payload.id ?? UUID.exec(file)?.[0]
      if (!sessionId || UUID.exec(sessionId)?.[0] !== sessionId || match?.excludeIds?.has(sessionId)) continue
      if (!match) return { sessionId, file }
      const created = Date.parse(meta.payload.timestamp ?? meta.timestamp ?? '') || (await stat(file)).birthtimeMs
      // An old conversation touched today is never a newly started pane's session.
      if (created < since - SLACK_MS) continue
      const firstPrompt = await codexFirstPrompt(file)
      const normalize = (text: string): string => text.replace(/\r\n/g, '\n').trim()
      const contains = (prompt: string): boolean => !!normalize(prompt) && normalize(firstPrompt).includes(normalize(prompt))
      const promptMatch = !!match.firstPrompt && contains(match.firstPrompt)
      if (!promptMatch && match.otherPrompts?.some(contains)) continue
      matches.push({ sessionId, file, created, promptMatch })
    } catch {
      // Not a rollout we can read; try the next one.
    }
  }
  matches.sort((a, b) => Number(b.promptMatch) - Number(a.promptMatch) ||
    Number(a.created < since) - Number(b.created < since) || Math.abs(a.created - since) - Math.abs(b.created - since) || a.sessionId.localeCompare(b.sessionId))
  if (matches[0]) return { sessionId: matches[0].sessionId, file: matches[0].file }
  return null
}

/** Copies a session found under `fromDir` to the same relative place under `toDir`. */
export async function copySession(found: FoundSession, fromDir: string, toDir: string): Promise<string> {
  if (samePath(fromDir, toDir)) return found.file
  const destination = (source: string): string => {
    const rel = relative(fromDir, source)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
      throw new Error('Session is outside the source account folder')
    return join(toDir, rel)
  }
  const target = destination(found.file)
  const extraTarget = found.extraDir ? destination(found.extraDir) : undefined
  await mkdir(dirname(target), { recursive: true })
  await copyFile(found.file, target)
  if (/^rollout-.*\.jsonl$/i.test(basename(target))) {
    const { size } = await stat(target)
    await writeFile(quotaCheckpoint(target), String(size))
  }
  if (found.extraDir && extraTarget) await cp(found.extraDir, extraTarget, { recursive: true })
  return target
}

const quotaCheckpoint = (file: string): string => `${file}.wsa-quota-start`

/** copySession preserves the rollout filename (including the session id) and records its prefix size. */
export async function copiedRolloutPrefix(previous: string, file: string): Promise<number> {
  if (basename(previous) !== basename(file) || !/^rollout-.*\.jsonl$/i.test(basename(file))) return 0
  try {
    return await copiedCodexBytes(file, (await stat(file)).size)
  } catch {
    return 0
  }
}

/** A copied conversation can already contain many "continue" turns. Only count a new user event. */
export async function codexContinued(file: string): Promise<boolean> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = await copiedCodexBytes(file, size)
    if (!start || start === size) return false
    const buf = Buffer.alloc(Math.min(size - start, 512 * 1024))
    const { bytesRead } = await handle.read(buf, 0, buf.length, size - buf.length)
    for (const line of buf.toString('utf8', 0, bytesRead).split('\n')) {
      if (!line.includes('continue')) continue
      try {
        const row = JSON.parse(line)
        const p = row.payload
        if (row.type === 'event_msg' && p?.type === 'user_message' && p.message === 'continue') return true
        const content = row.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage'
          ? p.item.content : row.type === 'response_item' && p?.type === 'message' && p.role === 'user' ? p.content : null
        if (Array.isArray(content) && content.length === 1 && content[0]?.text === 'continue') return true
      } catch { /* Partial record at a buffer boundary. */ }
    }
    return false
  } finally { await handle.close() }
}

/** A terminal repaint is not proof of a failed turn. Only a new, finished turn in
 * this account's portion of the rollout can authorize a destructive PTY restart. */
export async function codexLimitTurn(file: string, since: number): Promise<string | null> {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = await copiedCodexBytes(file, size)
    if (size <= start) return null
    const buffer = Buffer.alloc(Math.min(size - start, 512 * 1024))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length)
    const lines = buffer.toString('utf8', 0, bytesRead).trimEnd().split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      let row
      try { row = JSON.parse(lines[i]) } catch { return null }
      const p = row?.payload
      if (row?.type === 'response_item' || row?.type === 'turn_context') return null
      if (row?.type !== 'event_msg' || !p) continue
      if (p.type === 'thread_settings_applied') continue
      if (p.type !== 'task_complete' || p.error?.codex_error_info !== 'usage_limit_exceeded') return null
      const at = Date.parse(row.timestamp)
      if (!Number.isFinite(at) || at < since) return null
      return JSON.stringify([at, p.turn_id])
    }
    return null
  } finally { await handle.close() }
}

/** Copied history belongs to the source account. Only newly appended events reflect this account's quota. */
export async function copiedCodexBytes(file: string, size: number): Promise<number> {
  try {
    const offset = Number(await readFile(quotaCheckpoint(file), 'utf8'))
    return Number.isSafeInteger(offset) && offset > 0 && offset <= size ? offset : 0
  } catch {
    return 0
  }
}

/**
 * When Codex's exhausted rate-limit window resets (ms since epoch), read from the rollout's
 * latest token_count event: "rate_limits":{"primary":{"used_percent":100,"resets_at":<unix>},…}.
 */
export async function codexResetFromRollout(file: string): Promise<number | undefined> {
  let text = ''
  try {
    const handle = await open(file, 'r')
    try {
      const size = (await handle.stat()).size
      const length = Math.min(size - await copiedCodexBytes(file, size), 512 * 1024)
      const buf = Buffer.alloc(length)
      await handle.read(buf, 0, length, size - length)
      text = buf.toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue
    try {
      const limits = findKey(JSON.parse(lines[i]), 'rate_limits')
      if (!limits || typeof limits !== 'object') continue
      let reset: number | undefined
      for (const w of Object.values(limits as Record<string, unknown>)) {
        const win = w as { used_percent?: number; resets_at?: number } | null
        if (win && typeof win.used_percent === 'number' && win.used_percent >= 100 && typeof win.resets_at === 'number')
          reset = Math.max(reset ?? 0, win.resets_at * 1000)
      }
      return reset
    } catch {
      // A line cut at the start of the read window; keep looking.
    }
  }
  return undefined
}

function findKey(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined
  if (key in (value as object)) return (value as Record<string, unknown>)[key]
  for (const v of Object.values(value as object)) {
    const hit = findKey(v, key)
    if (hit !== undefined) return hit
  }
  return undefined
}
