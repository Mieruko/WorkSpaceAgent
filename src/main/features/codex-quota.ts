import type { AgentQuota, QuotaWindow } from '@shared/features/quota'

interface LiveWindow {
  usedPercent?: number
  windowDurationMins?: number
  resetsAt?: number | null
}

interface LiveLimits {
  limitId?: string
  primary?: LiveWindow | null
  secondary?: LiveWindow | null
  planType?: string | null
  rateLimitReachedType?: string | null
  spendControlReached?: boolean
}

export function parseCodexLimits(result: unknown, now = Date.now()): AgentQuota {
  const response = result as {
    rateLimits?: LiveLimits
    rateLimitsByLimitId?: Record<string, LiveLimits>
    ordinaryUsageAllowed?: boolean
  } | null
  const limits = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) throw new Error('No Codex plan limits returned.')
  let fiveHour: QuotaWindow | null = null
  let weekly: QuotaWindow | null = null
  for (const [index, raw] of [limits.primary, limits.secondary].entries()) {
    if (!raw || typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) continue
    const resetsAt = typeof raw.resetsAt === 'number' && raw.resetsAt > 0 ? raw.resetsAt * 1000 : null
    const window = { usedPercent: Math.max(0, Math.min(raw.usedPercent, 100)), resetsAt }
    if (raw.windowDurationMins ? raw.windowDurationMins >= 1440 : index === 1) weekly = window
    else fiveHour = window
  }
  const blocked = response?.ordinaryUsageAllowed === false || !!limits.spendControlReached || !!limits.rateLimitReachedType
  if (!fiveHour && !weekly && !blocked) throw new Error('No Codex usage windows. Check the account sign-in.')
  return {
    agent: 'codex', source: 'codex-live', observedAt: now, stale: false, fiveHour, weekly,
    plan: typeof limits.planType === 'string' ? limits.planType : null,
    rejected: blocked || [fiveHour, weekly].some((w) => w && w.usedPercent >= 100)
  }
}

/** Share concurrent refreshes of a profile. Failed reads keep the real observation time. */
export class CodexQuotaReader {
  private cache = new Map<string, { at: number; value: AgentQuota }>()
  private pending = new Map<string, Promise<AgentQuota>>()

  constructor(private live: (home: string) => Promise<unknown>, private log: (home: string) => Promise<AgentQuota>) {}

  read(home: string, force: boolean): Promise<AgentQuota> {
    const pending = this.pending.get(home)
    if (pending) return pending
    const last = this.cache.get(home)
    const now = Date.now()
    const reset = [last?.value.fiveHour, last?.value.weekly].some((w) =>
      w?.resetsAt && w.resetsAt > last!.at && w.resetsAt <= now)
    if (!force && !reset && last && now >= last.at && now - last.at < 55_000) return Promise.resolve(last.value)
    const request = this.fetch(home, last?.value).then((value) => {
      this.cache.set(home, { at: Date.now(), value })
      return value
    }).finally(() => this.pending.delete(home))
    this.pending.set(home, request)
    return request
  }

  private async fetch(home: string, previous?: AgentQuota): Promise<AgentQuota> {
    try {
      return parseCodexLimits(await this.live(home))
    } catch (e) {
      const log = await this.log(home)
      const best = previous && (previous.observedAt ?? 0) > (log.observedAt ?? 0) ? previous : log
      return { ...best, stale: true, error: e instanceof Error ? e.message : 'Codex usage unavailable.' }
    }
  }
}
