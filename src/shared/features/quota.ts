/** Agents with a plan quota worth balancing work across (a shell has none). */
export type QuotaAgent = 'claude' | 'codex' | 'antigravity'

export const QUOTA_AGENTS: QuotaAgent[] = ['claude', 'codex', 'antigravity']

/** Rough task size; L is four times the work of S. */
export type TaskSize = 'S' | 'M' | 'L'

export interface QuotaWindow {
  /** Percentage of the window used, 0-100. */
  usedPercent: number
  /** When the window resets (ms since epoch), if known. */
  resetsAt: number | null
}

/** Provider-defined pools, each with its own independent limits. */
export interface QuotaGroup {
  id: string
  label: string
  limits: {
    id: string
    label: string
    kind: 'five-hour' | 'weekly' | 'other'
    status: 'active' | 'disabled' | 'unknown'
    window: QuotaWindow | null
  }[]
}

/**
 * Where a reading came from:
 * - claude-usage: Claude Code's /usage data (exact)
 * - claude-event: the last rate-limit event a Claude session reported (usually one window only)
 * - codex-log: Codex's own session log (exact as of its last turn)
 * - manual: the user's estimate
 * - unknown: nothing to go on
 */
export type QuotaSource = 'claude-usage' | 'claude-event' | 'codex-live' | 'codex-log' | 'antigravity-usage' | 'manual' | 'unknown'

export interface AgentQuota {
  agent: QuotaAgent
  account?: { id: string; label: string }
  fiveHour: QuotaWindow | null
  weekly: QuotaWindow | null
  groups?: QuotaGroup[]
  source: QuotaSource
  /** When these numbers were true (ms). Null for manual/unknown. */
  observedAt: number | null
  /** Start of the underlying provider request, preserved across cache hits and shared reads. */
  readStartedAt?: number
  /** A live read failed and this is the last value we had. */
  stale: boolean
  /** The provider CLI explicitly reported that no user is signed in. */
  signedOut?: boolean
  /** The provider said the limit is hit and requests are being refused. */
  rejected: boolean
  /** Reset of a rejection event, when it does not include a full usage window. */
  rejectedUntil?: number | null
  /** Plan name as the provider reports it, e.g. "max" or "plus". */
  plan?: string | null
  /** Why the live read failed, for the card's tooltip. */
  error?: string
}

export interface CodexAccountQuota extends AgentQuota {
  agent: 'codex'
  account: NonNullable<AgentQuota['account']>
}

export interface QuotaReadings {
  claude: AgentQuota
  /** The preferred account supplies the existing per-agent task split. */
  codex: AgentQuota
  codexAccounts?: CodexAccountQuota[]
  antigravity?: AgentQuota
}

/** Legacy rate-limit info retained to read quota events saved by the removed Thread feature. */
export interface ClaudeRateLimitInfo {
  status: 'allowed' | 'allowed_warning' | 'rejected'
  /** Unix seconds. */
  resetsAt?: number
  rateLimitType?: string
  /** Fraction used, 0-1. */
  utilization?: number
}

export interface QuotaSettings {
  /** AGY pool used for allocation math only; this does not select the CLI model. */
  antigravityQuotaGroup: string | null
  /** Relative plan size: 30% left of a big plan is more work than 30% left of a small one. */
  capacity: Record<QuotaAgent, number>
  included: Record<QuotaAgent, boolean>
  /** "Assume X% used" per agent; overrides any reading when set. */
  manual: Record<QuotaAgent, number | null>
  /** Agents with less than this percent left get no new work. */
  reservePercent: number
  /** Most panes per agent kind that Run plan and auto-dispatch keep busy at once. */
  maxParallel: number
  /** Per workspace id: hand To do tasks to agents as panes free up. */
  autoDispatch: Record<string, boolean>
  /** Per task id. Missing means M when sizes are on. */
  taskSizes: Record<string, TaskSize>
  useSizes: boolean
  /** Per task id: the user's choice of agent, overriding the proposed split. */
  overrides: Record<string, QuotaAgent>
}

export const DEFAULT_QUOTA_SETTINGS: QuotaSettings = {
  antigravityQuotaGroup: null,
  capacity: { claude: 1, codex: 1, antigravity: 1 },
  included: { claude: true, codex: true, antigravity: true },
  manual: { claude: null, codex: null, antigravity: null },
  reservePercent: 5,
  maxParallel: 3,
  autoDispatch: {},
  taskSizes: {},
  useSizes: false,
  overrides: {}
}

/** window.api.quota: per-agent plan usage, used to split work across agents by remaining quota. */
export interface QuotaApi {
  /** Current readings for Claude, Codex and Antigravity. Claude's /usage answer is cached ~60s unless `force`. */
  read: (opts?: { force?: boolean; cwd?: string; skip?: QuotaAgent[] }) => Promise<QuotaReadings>
  loadSettings: () => Promise<Partial<QuotaSettings>>
  saveSettings: (settings: QuotaSettings) => void
  /** An agent pane printed a usage-limit message. */
  onLimitHit: (cb: (agent: QuotaAgent, accountId?: string, epoch?: number) => void) => () => void
}
