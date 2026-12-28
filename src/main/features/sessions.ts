import { randomUUID } from 'crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import type { AgentKind, AgentStatus, PersistedState, PtyCreateOptions } from '@shared/types'
import type { MainContext } from '../context'
import type { PtyManager } from '../pty'
import { resumeArgsFor } from '../agents'
import { claudeSessionExists, claudeSessionFile, codexRolloutFile, findCodexSession, findSessionByMarker, submittedCodexSession } from './accounts-sessions'
import { setPaneTranscriptLocator, setSessionRebinder } from './usage'

/** After a transcript lookup misses, the CLI's session folders are not scanned again for this long. */
const TRANSCRIPT_RETRY_MS = 30_000

export interface PaneSession {
  agent: 'claude' | 'codex'
  cwd: string
  sessionId: string
  updatedAt: number
  configDir?: string
}

interface RunningPane {
  agent: AgentKind
  cwd: string
  startedAt: number
  configDir: string
  firstPrompt?: string
  status: AgentStatus
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const sameCwd = (a: string, b: string): boolean => {
  const normalize = (p: string): string => {
    const path = resolve(p)
    return process.platform === 'win32' ? path.toLowerCase() : path
  }
  return normalize(a) === normalize(b)
}
const configDir = (agent: AgentKind, env: Record<string, string>): string =>
  agent === 'claude' ? env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') : env.CODEX_HOME || join(homedir(), '.codex')

/** Pane identities survive processes; only saved workspace membership prunes this registry. */
export class PaneSessions {
  private records = new Map<string, PaneSession>()
  private running = new Map<string, RunningPane>()
  private allowedIds?: Set<string>
  private timer?: NodeJS.Timeout
  private dirty = false
  private discovery: Promise<void> = Promise.resolve()

  constructor(private file: string, private ptys: PtyManager) {
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [id, value] of Object.entries(raw)) {
          const entry = value as Partial<PaneSession> | null
          if (entry && (entry.agent === 'claude' || entry.agent === 'codex') && typeof entry.cwd === 'string' &&
            typeof entry.sessionId === 'string' && UUID.test(entry.sessionId) && typeof entry.updatedAt === 'number')
            this.records.set(id, entry as PaneSession)
        }
      }
    } catch { /* First launch, or an unreadable registry: start fresh. */ }

    ptys.setResumeProvider((options, env) => this.prepare(options, env))
    ptys.addStartListener((id) => {
      const info = ptys.info(id)
      const launch = ptys.launchInfo(id)
      if (!info || !launch) return
      const pane: RunningPane = { ...info, configDir: configDir(info.agent, launch.env), status: 'starting' }
      this.running.set(id, pane)
      // Explicit account respawns bypass prepare(), so adopt their session ID here too.
      const flag = info.agent === 'claude' ? launch.extraArgs.findIndex((arg) => arg === '--resume' || arg === '--session-id')
        : info.agent === 'codex' ? launch.extraArgs.indexOf('resume') : -1
      const sessionId = flag >= 0 ? launch.extraArgs[flag + 1] : undefined
      if ((info.agent === 'claude' || info.agent === 'codex') && sessionId && UUID.test(sessionId))
        this.remember(id, info.agent, info.cwd, sessionId)
      else if (this.records.delete(id)) this.changed()
    })
    ptys.addPromptListener((id, text) => {
      const pane = this.running.get(id)
      if (pane && pane.firstPrompt === undefined) pane.firstPrompt = text
    })
    ptys.addStatusListener((id, status) => {
      const pane = this.running.get(id)
      if (!pane) return
      const previous = pane.status
      pane.status = status
      if ((previous === 'working' && status === 'idle') || status === 'exited') {
        void this.discover().catch((error) => console.error('Session discovery failed', error)).finally(() => {
          // Keep the durable record, but a dead process must not claim future rollouts.
          if (status === 'exited' && this.running.get(id) === pane) this.running.delete(id)
        })
      }
    })
  }

  private prepare({ id, agent, cwd }: PtyCreateOptions, env: Record<string, string>): { args: string[]; resumed: boolean } {
    const previous = this.records.get(id)
    const dir = configDir(agent, env)
    const known = previous?.agent === agent && sameCwd(previous.cwd, cwd) &&
      (typeof previous.configDir !== 'string' || sameCwd(previous.configDir, dir)) ? previous : undefined
    if (agent === 'claude') {
      const sessionId = known?.sessionId ?? randomUUID()
      const resumed = !!known && claudeSessionExists(dir, cwd, sessionId)
      this.remember(id, agent, cwd, sessionId, dir)
      return { args: resumed ? resumeArgsFor(agent, sessionId) : ['--session-id', sessionId], resumed }
    }
    if (agent === 'codex' && known) return { args: resumeArgsFor(agent, known.sessionId), resumed: true }
    if (this.records.delete(id)) this.changed()
    return { args: [], resumed: false }
  }

  private remember(id: string, agent: PaneSession['agent'], cwd: string, sessionId: string, dir = this.running.get(id)?.configDir): void {
    this.records.set(id, { agent, cwd, sessionId, updatedAt: Date.now(), configDir: dir })
    this.changed()
  }

  private changed(): void {
    this.dirty = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      try { this.persist() } catch (error) { console.error('Failed to save pane sessions', error) }
    }, 200)
    this.timer.unref()
  }

  /** Synchronous small atomic write also lets the close timeout save all IDs already known. */
  persist(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.dirty) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.records), null, 2), 'utf8')
    renameSync(`${this.file}.tmp`, this.file)
    this.dirty = false
  }

  /** Serialize claims across simultaneous idle notifications from a swarm. */
  discover(paneId?: string): Promise<void> {
    this.discovery = this.discovery.catch(() => {}).then(async () => {
      for (const [id, pane] of this.running) {
        if (paneId !== undefined && (paneId !== id || !pane.firstPrompt)) continue
        if (pane.agent !== 'codex' || this.records.has(id) || !this.kept(id)) continue
        const excludeIds = new Set([...this.records].filter(([other]) => other !== id).map(([, record]) => record.sessionId))
        const otherPrompts = [...this.running].filter(([other, state]) => other !== id && state.agent === 'codex' &&
          sameCwd(state.cwd, pane.cwd) && sameCwd(state.configDir, pane.configDir))
          .map(([, state]) => state.firstPrompt).filter((text): text is string => !!text)
        const found = await findCodexSession(pane.configDir, pane.cwd, pane.startedAt, { excludeIds, firstPrompt: pane.firstPrompt, otherPrompts })
        // A save, kill or account switch may happen while reading rollout files.
        if (found && this.running.get(id) === pane && !this.records.has(id) && this.kept(id))
          this.remember(id, 'codex', pane.cwd, found.sessionId)
      }
    })
    return this.discovery
  }

  prune(state: Pick<PersistedState, 'workspaces'>): void {
    this.allowedIds = new Set(state.workspaces.flatMap((workspace) => workspace.panes.map((pane) => pane.id)))
    for (const id of this.records.keys()) if (!this.kept(id)) {
      this.records.delete(id)
      this.changed()
    }
    for (const id of this.running.keys()) if (!this.kept(id)) this.running.delete(id)
  }

  /** Panes are kept while a saved workspace has them. */
  private kept(id: string): boolean {
    return !this.allowedIds || this.allowedIds.has(id)
  }

  async flush(): Promise<void> {
    try { await this.discover() } finally { this.persist() }
  }

  /**
   * After the pane's conversation was cleared (/clear, /new), adopts the new session whose first prompts contain
   * `marker`; another pane's session is never taken. True once found (or when the pane has no session to follow).
   */
  async rebind(id: string, marker: string, since: number): Promise<boolean> {
    const current = this.session(id)
    if (!current) return true
    const found = await findSessionByMarker(current.agent, current.configDir, current.cwd, since, marker)
    if (!found) return false
    const claimed = [...this.records].some(([other, record]) => other !== id && record.sessionId === found.sessionId)
    if (!claimed && found.sessionId !== this.records.get(id)?.sessionId) this.remember(id, current.agent, current.cwd, found.sessionId)
    return true
  }

  async recoverSubmission(id: string): Promise<void> {
    const pane = this.running.get(id)
    if (pane?.agent !== 'codex' || !this.kept(id)) return
    const submitted = this.ptys.lastSubmission(id)
    if (!submitted || submitted < pane.startedAt) return
    const found = await submittedCodexSession(pane.configDir, pane.cwd, submitted).catch(() => null)
    if (!found || this.running.get(id) !== pane || this.ptys.lastSubmission(id) !== submitted ||
        !this.kept(id) || this.records.get(id)?.sessionId === found.sessionId) return
    if ([...this.records].some(([other, record]) => other !== id && record.sessionId === found.sessionId)) return
    if ([...this.running].some(([other, p]) => other !== id && p.agent === 'codex' &&
        sameCwd(p.configDir, pane.configDir) && sameCwd(p.cwd, pane.cwd) &&
        Math.abs(this.ptys.lastSubmission(other) - submitted) <= 4000)) return
    this.remember(id, 'codex', pane.cwd, found.sessionId)
  }

  /** The session a pane runs, with the config folder its process uses (for reading its transcript). */
  session(id: string): (PaneSession & { configDir: string }) | undefined {
    const record = this.records.get(id)
    if (!record) return undefined
    return { ...record, configDir: this.running.get(id)?.configDir ?? record.configDir ?? configDir(record.agent, {}) }
  }

  saved(id: string): PaneSession | undefined {
    return this.records.get(id)
  }
}

let registry: PaneSessions | undefined

export function register(ctx: MainContext): void {
  const sessions = new PaneSessions(ctx.dataFile('pane-sessions.json'), ctx.ptys)
  registry = sessions
  // Lets token usage (usage.ts) read a pane's transcript without depending on this module.
  const found = new Map<string, string>()
  const missed = new Map<string, number>()
  setSessionRebinder((paneId, marker, since) => sessions.rebind(paneId, marker, since))
  setPaneTranscriptLocator(async (paneId, force) => {
    // An idle listener may be reading the final answer before rollout discovery has finished.
    if (!sessions.session(paneId)) await sessions.discover(paneId)
    const s = sessions.session(paneId)
    if (!s) return undefined
    const key = `${s.agent}:${s.configDir}:${s.sessionId}`
    let file = found.get(key)
    if (!file && (force || Date.now() - (missed.get(key) ?? 0) > TRANSCRIPT_RETRY_MS)) {
      file = s.agent === 'claude' ? claudeSessionFile(s.configDir, s.cwd, s.sessionId) : await codexRolloutFile(s.configDir, s.sessionId)
      if (file) found.set(key, file)
      else missed.set(key, Date.now())
    }
    return file ? { agent: s.agent, file } : undefined
  })
}

export const prune = (state: Pick<PersistedState, 'workspaces'>): void => registry?.prune(state)
export const persist = (): void => registry?.persist()
export const flush = async (): Promise<void> => { await registry?.flush() }
export const savedSession = (paneId: string): PaneSession | undefined => registry?.saved(paneId)

export async function findPaneCodexSession(paneId: string, dir: string): Promise<{ sessionId: string; file: string } | null> {
  await registry?.recoverSubmission(paneId)
  if (!registry?.session(paneId)) await registry?.discover()
  const session = registry?.session(paneId)
  if (session?.agent !== 'codex' || !sameCwd(session.configDir, dir)) return null
  const file = await codexRolloutFile(dir, session.sessionId)
  return file ? { sessionId: session.sessionId, file } : null
}
