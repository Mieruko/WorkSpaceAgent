import { app, ipcMain } from 'electron'
import { execFile } from 'child_process'
import { existsSync, promises as fs, readFileSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join, sep } from 'path'
import { promisify } from 'util'

const run = promisify(execFile)
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import type { AccountsSnapshot } from '@shared/features/accounts'
import {
  DEFAULT_QUOTA_SETTINGS,
  type AgentQuota,
  type ClaudeRateLimitInfo,
  type CodexAccountQuota,
  type QuotaAgent,
  type QuotaReadings,
  type QuotaSettings,
  type QuotaWindow
} from '@shared/features/quota'
import { reviveLegacyAgent } from '@shared/types'
import { detectAgents, resolvedAgentPath } from '../agents'
import { readCodexLimits, startCodexServer } from '../agent-models'
import { CodexQuotaReader } from './codex-quota'
import type { MainContext } from '../context'
import { agentEnv } from '../env'
import { StateWriter } from '../state-writer'
import { copiedCodexBytes } from './accounts-sessions'
import { parseAntigravityUsage } from './antigravity-quota'
export { parseAntigravityUsage } from './antigravity-quota'

/**
 * Main-process side of the quota feature: reads plan usage per agent (channels prefixed 'quota:').
 * - Codex account/rateLimits/read, with session logs as an offline fallback.
 * - Claude Code answers /usage over the Agent SDK's control channel without running a model turn.
 * - Antigravity CLI answers /usage in print mode (-p '/usage').
 * All are read-only.
 */

const CLAUDE_TTL_MS = 60_000
const CLAUDE_TIMEOUT_MS = 30_000
const ANTIGRAVITY_TTL_MS = 60_000
const CODEX_FILES = 8
const CODEX_DAY_DIRS = 14
const TAIL_CHUNK = 256 * 1024
const LIMIT_HIT_THROTTLE_MS = 60_000

interface Persisted {
  settings?: Partial<QuotaSettings>
  /** Last good /usage reading, shown as stale when a live read fails. */
  claudeExact?: AgentQuota | null
  claudeAccountId?: string
  claudeEvent?: { info: ClaudeRateLimitInfo; at: number } | null
  antigravityExact?: AgentQuota | null
}

let file = ''
let persisted: Persisted = {}

function load(): void {
  try {
    persisted = JSON.parse(readFileSync(file, 'utf8'), reviveLegacyAgent) as Persisted
  } catch {
    persisted = {}
  }
}

// Readings are saved every minute. A write that is cut short must not cost the user's settings.
const writer = new StateWriter<Persisted>(() => file)
const save = (): void => writer.save(persisted)

const empty = (agent: QuotaAgent): AgentQuota => ({
  agent,
  fiveHour: null,
  weekly: null,
  source: 'unknown',
  observedAt: null,
  stale: false,
  rejected: false
})

/** Keep the last observation and its reset boundary across app restarts.
 * A passed reset releases the old rejection but supplies no new measurement. */
function current(w: QuotaWindow | null, now = Date.now()): (QuotaWindow & { resetPending?: true }) | null {
  return w && w.resetsAt !== null && w.resetsAt <= now ? { ...w, resetPending: true } : w
}

function exhausted(w: QuotaWindow | null): boolean {
  return !!w && w.usedPercent >= 100 && !current(w)?.resetPending
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms)
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e))
    )
  })
}

// ---------- Codex ----------

async function listDesc(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).sort().reverse()
  } catch {
    return []
  }
}

/** Most recently written rollout files from the newest day folders (sessions/YYYY/MM/DD). */
async function recentRollouts(home: string): Promise<string[]> {
  const root = join(home, 'sessions')
  const found: { path: string; mtime: number }[] = []
  let days = 0
  outer: for (const y of await listDesc(root))
    for (const m of await listDesc(join(root, y)))
      for (const d of await listDesc(join(root, y, m))) {
        const dir = join(root, y, m, d)
        for (const name of await listDesc(dir)) {
          if (!/^rollout-.*\.jsonl$/.test(name)) continue
          const path = join(dir, name)
          try {
            found.push({ path, mtime: (await fs.stat(path)).mtimeMs })
          } catch {
            // rotated away mid-scan
          }
        }
        if (++days >= CODEX_DAY_DIRS || found.length >= CODEX_FILES * 4) break outer
      }
  return found
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, CODEX_FILES)
    .map((f) => f.path)
}

interface CodexWindowRaw {
  used_percent?: number
  window_minutes?: number
  resets_at?: number
}

interface CodexRateLimits {
  limit_id?: string
  primary?: CodexWindowRaw | null
  secondary?: CodexWindowRaw | null
  plan_type?: string | null
  rate_limit_reached_type?: string | null
}

function parseRateLimits(line: string): { limits: CodexRateLimits; at: number } | null {
  try {
    const obj = JSON.parse(line) as { timestamp?: string; payload?: { type?: string; rate_limits?: CodexRateLimits } }
    if (obj.payload?.type !== 'token_count') return null
    const limits = obj.payload?.rate_limits
    // Other buckets (e.g. "premium") track a single model, not the plan's own windows.
    if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) return null
    if (!limits.primary && !limits.secondary) return null
    const at = obj.timestamp ? Date.parse(obj.timestamp) : NaN
    return { limits, at: Number.isFinite(at) ? at : 0 }
  } catch {
    return null
  }
}

/** The file's last rate_limits record, reading backwards in chunks since rollouts grow large. */
async function lastRateLimits(path: string): Promise<{ limits: CodexRateLimits; at: number } | null> {
  const fh = await fs.open(path, 'r')
  try {
    const { size } = await fh.stat()
    const start = await copiedCodexBytes(path, size)
    let pos = size
    let carry = Buffer.alloc(0)
    while (pos > start) {
      const len = Math.min(TAIL_CHUNK, pos - start)
      pos -= len
      const chunk = Buffer.alloc(len)
      await fh.read(chunk, 0, len, pos)
      const data = Buffer.concat([chunk, carry])
      let end = data.length
      while (end > 0) {
        const nl = data.lastIndexOf(10, end - 1)
        if (nl < 0 && pos > start) break
        const line = data.subarray(nl + 1, end).toString('utf8')
        if (line.includes('"rate_limits"')) {
          const hit = parseRateLimits(line)
          if (hit) return hit
        }
        if (nl < 0) break
        end = nl
      }
      carry = Buffer.from(data.subarray(0, end))
    }
    return null
  } finally {
    await fh.close()
  }
}

function codexWindow(raw: CodexWindowRaw | null | undefined): QuotaWindow | null {
  if (!raw || typeof raw.used_percent !== 'number') return null
  return { usedPercent: raw.used_percent, resetsAt: raw.resets_at ? raw.resets_at * 1000 : null }
}

async function readCodexLog(home: string): Promise<AgentQuota> {
  try {
    for (const path of await recentRollouts(home)) {
      const hit = await lastRateLimits(path).catch(() => null)
      if (!hit) continue
      const { limits, at } = hit
      // primary is the 5-hour window and secondary the weekly one; window_minutes confirms it.
      const windows = [limits.primary, limits.secondary]
      const short = windows.find((w) => w && (w.window_minutes ?? 0) < 24 * 60) ?? limits.primary
      const long = windows.find((w) => w && (w.window_minutes ?? 0) >= 24 * 60) ?? limits.secondary
      const fiveHour = current(codexWindow(short))
      const weekly = current(codexWindow(long))
      const full = [fiveHour, weekly].some(exhausted)
      // A "limit reached" flag only holds until the window it refers to resets.
      const reachedType = limits.rate_limit_reached_type ?? ''
      const reachedWindow = /secondary|week/i.test(reachedType) ? weekly : fiveHour
      const reached = !!reachedType && reachedWindow?.resetsAt != null && !reachedWindow.resetPending
      return {
        agent: 'codex',
        fiveHour,
        weekly,
        source: 'codex-log',
        observedAt: at,
        stale: false,
        rejected: full || reached,
        rejectedUntil: reached ? reachedWindow?.resetsAt : null,
        plan: limits.plan_type ?? null
      }
    }
    return { ...empty('codex'), error: 'No Codex session log with usage yet' }
  } catch (e) {
    return { ...empty('codex'), error: message(e) }
  }
}

const codexReader = new CodexQuotaReader(async (home) => {
  if (!resolvedAgentPath('codex')) await detectAgents()
  if (!resolvedAgentPath('codex')) throw new Error('Codex CLI not found.')
  const env = agentEnv('codex', { CODEX_HOME: home })
  return readCodexLimits(startCodexServer(tmpdir(), env))
}, readCodexLog)

// ---------- Claude ----------

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
let sdk: Promise<Sdk> | null = null
// The SDK is ESM-only and the main bundle is CommonJS, so it must come in through import().
const loadSdk = (): Promise<Sdk> => (sdk ??= import('@anthropic-ai/claude-agent-sdk'))

let executable: Promise<string | undefined> | null = null

/**
 * The SDK spawns a native Claude Code binary directly (never node, so electron.exe as execPath does
 * not matter). Its default lookup goes through require.resolve, which in a packaged app points inside
 * app.asar where nothing can be spawned, so resolve the unpacked copy; failing that, the user's claude.
 */
function claudeExecutable(): Promise<string | undefined> {
  executable ??= (async () => {
    const bin = process.platform === 'win32' ? 'claude.exe' : 'claude'
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`
    try {
      // electron-builder can nest the native dependency under the SDK instead of hoisting it.
      const sdkEntry = createRequire(join(app.getAppPath(), 'package.json')).resolve('@anthropic-ai/claude-agent-sdk')
      const resolved = createRequire(sdkEntry).resolve(`${pkg}/${bin}`)
      const path = resolved.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)
      if (existsSync(path)) return path
    } catch {
      // not installed for this platform
    }
    try {
      const isWindows = process.platform === 'win32'
      const { stdout } = await promisify(execFile)(isWindows ? 'where.exe' : 'which', ['claude'], {
        windowsHide: true
      })
      const hits = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      // npm's .cmd shim cannot be spawned without a shell; the native installer's claude.exe can.
      return isWindows ? hits.find((h) => /\.exe$/i.test(h)) : hits[0]
    } catch {
      return undefined
    }
  })()
  return executable
}

/**
 * Asks Claude Code for its /usage data. The prompt stream never yields, so no user message is sent
 * and no model turn runs; the CLI only answers the get_usage control request and is then closed.
 * Settings, tools, MCP servers and session persistence are all off so nothing else starts either.
 */
async function fetchClaudeUsage(cwd: string): Promise<SDKControlGetUsageResponse> {
  const { query } = await loadSdk()
  let finish = (): void => undefined
  const finished = new Promise<void>((resolve) => (finish = resolve))
  async function* noPrompt(): AsyncGenerator<never> {
    await finished
  }
  const abortController = new AbortController()
  const q = query({
    prompt: noPrompt(),
    options: {
      cwd,
      env: agentEnv('claude'),
      abortController,
      pathToClaudeCodeExecutable: await claudeExecutable(),
      persistSession: false,
      settingSources: [],
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      maxTurns: 1
    }
  })
  try {
    return await withTimeout(
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      CLAUDE_TIMEOUT_MS,
      'Claude usage'
    )
  } finally {
    finish()
    try {
      q.close()
    } catch {
      abortController.abort()
    }
  }
}

const isoMs = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : null
}

function claudeWindow(w: { utilization: number | null; resets_at: string | null } | null | undefined): QuotaWindow | null {
  if (!w || typeof w.utilization !== 'number') return null
  return { usedPercent: w.utilization, resetsAt: isoMs(w.resets_at) }
}

function fromUsage(r: SDKControlGetUsageResponse): AgentQuota {
  if (!r.rate_limits_available || !r.rate_limits) {
    throw new Error('Claude has no plan limits here (API key or third-party provider)')
  }
  const fiveHour = current(claudeWindow(r.rate_limits.five_hour))
  const weekly = current(claudeWindow(r.rate_limits.seven_day))
  return {
    agent: 'claude',
    fiveHour,
    weekly,
    source: 'claude-usage',
    observedAt: Date.now(),
    stale: false,
    rejected: [fiveHour, weekly].some(exhausted),
    plan: r.subscription_type
  }
}

/** Lays a newer rate-limit event over a reading: it covers the one window it names. */
export function withEvent(base: AgentQuota): AgentQuota {
  if (base.signedOut) return base
  const full = [base.fiveHour, base.weekly].filter((w) => w && w.usedPercent >= 100)
  base = { ...base, rejected: base.rejected && (full.length > 0
    ? full.some(exhausted)
    : base.rejectedUntil == null || base.rejectedUntil > Date.now()),
    fiveHour: current(base.fiveHour), weekly: current(base.weekly) }
  const ev = persisted.claudeEvent
  if (!ev || (base.observedAt !== null && ev.at <= base.observedAt)) return base
  const { info, at } = ev
  const resetsAt = info.resetsAt ? info.resetsAt * 1000 : null
  const window: QuotaWindow | null =
    typeof info.utilization === 'number'
      ? { usedPercent: Math.min(100, info.utilization * 100), resetsAt }
      : info.status === 'rejected'
        ? { usedPercent: 100, resetsAt }
        : null
  const next: AgentQuota = { ...base, source: 'claude-event', observedAt: at }
  if (window && info.rateLimitType === 'five_hour') next.fiveHour = window
  else if (window && info.rateLimitType?.startsWith('seven_day')) next.weekly = window
  next.fiveHour = current(next.fiveHour)
  next.weekly = current(next.weekly)
  next.rejected = info.status === 'rejected' && (resetsAt === null || resetsAt > Date.now())
  next.rejected ||= [next.fiveHour, next.weekly].some(exhausted)
  next.rejectedUntil = resetsAt
  return next
}

let claudeCache: { at: number; quota: AgentQuota; accountId: string } | null = null
const claudeInflight = new Map<string, Promise<AgentQuota>>()

/** Only report sign-out when the CLI confirms it. Network errors are not login failures. */
async function claudeSignedOut(): Promise<boolean> {
  const bin = resolvedAgentPath('claude') ?? await claudeExecutable()
  if (!bin || /\.(cmd|bat)$/i.test(bin)) return false
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status', '--json'], {
      cwd: tmpdir(), env: agentEnv('claude'), windowsHide: true, timeout: 5000
    }, (_error, stdout) => {
      try { resolve(JSON.parse(stdout).loggedIn === false) } catch { resolve(false) }
    })
  })
}

function readClaude(force: boolean, cwd: string, accountId: string): Promise<AgentQuota> {
  if (!force && claudeCache?.accountId === accountId && Date.now() - claudeCache.at < CLAUDE_TTL_MS) {
    return Promise.resolve(withEvent(claudeCache.quota))
  }
  const pending = claudeInflight.get(accountId)
  if (pending) return pending.then(withEvent)
  const readStartedAt = Date.now()
  const request = (async () => {
    let quota: AgentQuota
    try {
      quota = { ...fromUsage(await fetchClaudeUsage(cwd)), readStartedAt }
      persisted.claudeExact = quota
      persisted.claudeAccountId = accountId
      save()
    } catch (e) {
      // Last good reading (stale), refreshed by any newer rate-limit event in withEvent().
      const last = (persisted.claudeAccountId ?? 'default') === accountId ? persisted.claudeExact : null
      if (await claudeSignedOut()) {
        quota = { ...empty('claude'), signedOut: true, error: 'Sign in to Claude Code to read usage.' }
      } else quota = last
        ? { ...last, stale: true, error: message(e) }
        : { ...empty('claude'), error: message(e) }
    }
    // Failures are cached too, so a broken CLI is not respawned on every poll.
    claudeCache = { at: Date.now(), quota, accountId }
    return quota
  })().finally(() => claudeInflight.delete(accountId))
  claudeInflight.set(accountId, request)
  return request.then(withEvent)
}

// ---------- Antigravity ----------

let antigravityCache: { at: number; quota: AgentQuota } | null = null
let antigravityInflight: Promise<AgentQuota> | null = null

function antigravityExecutable(): string {
  return (
    resolvedAgentPath('antigravity') ||
    (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '') ||
    'agy'
  )
}

async function fetchAntigravityUsage(cwd: string): Promise<string> {
  const agy = antigravityExecutable()
  const { stdout } = await withTimeout(
    run(agy, ['-p', '/usage'], {
      cwd,
      windowsHide: true,
      env: agentEnv('antigravity')
    }),
    15_000,
    'Antigravity /usage'
  )
  return stdout
}

function readAntigravity(force: boolean, cwd: string): Promise<AgentQuota> {
  if (!force && antigravityCache && Date.now() - antigravityCache.at < ANTIGRAVITY_TTL_MS) {
    return Promise.resolve(antigravityCache.quota)
  }
  antigravityInflight ??= (async () => {
    let quota: AgentQuota
    try {
      const readStartedAt = Date.now()
      const out = await fetchAntigravityUsage(cwd)
      quota = { ...parseAntigravityUsage(out), readStartedAt }
      persisted.antigravityExact = quota
      save()
    } catch (e) {
      const last = persisted.antigravityExact
      quota = last
        ? { ...last, stale: true, error: message(e) }
        : { ...empty('antigravity'), error: message(e) }
    }
    antigravityCache = { at: Date.now(), quota }
    return quota
  })().finally(() => (antigravityInflight = null))

  return antigravityInflight
}

// ---------- usage-limit messages in panes ----------

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const LIMIT_PATTERNS = [
  /usage limit reached/i,
  /you['’]ve hit your (usage |session |weekly )?limit/i,
  /(5-hour|weekly|session) limit reached/i,
  /quota exceeded|resource_exhausted/i
]

export function watchPanes(ctx: MainContext): () => void {
  const tails = new Map<string, string>()
  const lastHit = new Map<string, number>()
  ctx.ptys.addStartListener((id) => tails.delete(id))
  ctx.ptys.addOutputListener((id, data) => {
    const agent = ctx.ptys.info(id)?.agent
    // Claude and Codex publish only confirmed hits in accounts.ts.
    if (agent !== 'antigravity') return
    const tail = ((tails.get(id) ?? '') + data.replace(ANSI, '')).slice(-400)
    tails.set(id, tail)
    if (!LIMIT_PATTERNS.some((p) => p.test(tail))) return
    tails.set(id, '')
    const now = Date.now()
    const accountId = ctx.ptys.accountId(id)
    const key = JSON.stringify([agent, accountId])
    const previous = lastHit.get(key)
    if (previous !== undefined && now >= previous && now - previous < LIMIT_HIT_THROTTLE_MS) return
    lastHit.set(key, now)
    antigravityCache = null
    ctx.send('quota:limit-hit', agent, accountId)
  })
  // Even within the throttle interval, a hit must invalidate a new reading.
  return () => lastHit.clear()
}

export function register(ctx: MainContext, readAccounts: () => AccountsSnapshot): void {
  file = ctx.dataFile('quota.json')
  load()
  const beginRead = watchPanes(ctx)

  // The Codex reader shares both pending promises and cached result objects.
  // The first caller observes the original request start, even across a renderer reload.
  const codexStarts = new WeakMap<AgentQuota, number>()
  ipcMain.handle('quota:read', async (_e, opts?: { force?: boolean; cwd?: string; skip?: QuotaAgent[] }): Promise<QuotaReadings> => {
    const cwd = opts?.cwd && existsSync(opts.cwd) ? opts.cwd : tmpdir()
    beginRead()
    const snapshot = readAccounts()
    const { activeId, accounts } = snapshot.codex
    const [claude, codexAccounts, antigravity] = await Promise.all([
      opts?.skip?.includes('claude') ? empty('claude') : readClaude(!!opts?.force, cwd, snapshot.claude.activeId),
      opts?.skip?.includes('codex') ? [] : Promise.all(accounts.map(async ({ id, label, dir }): Promise<CodexAccountQuota> => {
        const started = Date.now()
        const reading = await codexReader.read(dir, !!opts?.force)
        if (!codexStarts.has(reading)) codexStarts.set(reading, started)
        return { ...reading, readStartedAt: codexStarts.get(reading), agent: 'codex', account: { id, label } }
      })),
      opts?.skip?.includes('antigravity') ? empty('antigravity') : readAntigravity(!!opts?.force, cwd)
    ])
    const codex = codexAccounts.find((r) => r.account.id === activeId) ?? empty('codex')
    const active = snapshot.claude.accounts.find((a) => a.id === snapshot.claude.activeId)
    if (active) claude.account = { id: active.id, label: active.label }
    return { claude, codex, codexAccounts, antigravity }
  })
  ipcMain.handle('quota:settings:load', () => ({ ...DEFAULT_QUOTA_SETTINGS, ...persisted.settings }))
  ipcMain.on('quota:settings:save', (_e, settings: QuotaSettings) => {
    persisted.settings = settings
    save()
  })
}
