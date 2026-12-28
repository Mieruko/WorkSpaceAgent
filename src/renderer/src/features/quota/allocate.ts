import { MAX_PANES, type AgentStatus, type Workspace } from '@shared/types'
import type { AgentQuota, QuotaAgent, QuotaWindow, TaskSize } from '@shared/features/quota'

/**
 * Pure quota math: how much each agent has left, and how to split tasks across agents in
 * proportion to it. No store, no window.api, so it runs under plain node in the unit tests.
 */

export const SIZE_UNITS: Record<TaskSize, number> = { S: 1, M: 2, L: 4 }

export type ExclusionReason = 'not-installed' | 'excluded' | 'unknown' | 'reserve' | 'rejected'

export interface AgentInput {
  agent: QuotaAgent
  /** Percent used, 0-100; null when unknown. */
  fiveHourUsed: number | null
  weeklyUsed: number | null
  /** Relative plan size, default 1. */
  capacity: number
  installed: boolean
  included: boolean
  /** The provider is refusing requests (limit hit). */
  rejected: boolean
}

export interface AgentShare {
  agent: QuotaAgent
  /** Fraction of the tighter window still free, 0-1; null when unknown. */
  left: number | null
  /** left × capacity: the amount of work this agent can still take. */
  headroom: number
  /** Share of new work, 0-1; 0 when excluded. Shares of eligible agents sum to 1. */
  weight: number
  reason: ExclusionReason | null
}

/** The provider has not measured the new window yet. */
export function reportedUsed(w: QuotaWindow | null, now: number): number | null {
  return w && (w.resetsAt === null || w.resetsAt > now) ? w.usedPercent : null
}

/** An expired window no longer constrains the split. Dispatch checks freshness separately. */
export function effectiveUsed(w: (QuotaWindow & { resetPending?: true }) | null, now: number): number | null {
  return w && !w.resetPending ? reportedUsed(w, now) ?? 0 : null
}

export function isRejected(reading: AgentQuota | null, now: number): boolean {
  if (!reading?.rejected) return false
  const full = [reading.fiveHour, reading.weekly].filter((w) => w && w.usedPercent >= 100)
  if (full.length) return full.some((w) => (effectiveUsed(w, now) ?? 0) >= 100)
  return reading.rejectedUntil == null || reading.rejectedUntil > now
}

/** Compare in the provider's percent units. Converting to a fraction first can turn 10% into 9.999…%. */
export function leftPercentOf(a: Pick<AgentInput, 'fiveHourUsed' | 'weeklyUsed'>): number | null {
  const known = [a.fiveHourUsed, a.weeklyUsed].filter((u): u is number => u !== null)
  if (known.length === 0) return null
  return Math.min(100, Math.max(0, 100 - Math.max(...known)))
}

/** Free fraction of the tighter of the two windows; a missing window does not constrain. */
export function leftOf(a: Pick<AgentInput, 'fiveHourUsed' | 'weeklyUsed'>): number | null {
  const percent = leftPercentOf(a)
  return percent === null ? null : percent / 100
}

/** Headroom and target share per agent. `reservePercent`: agents with less left get nothing. */
export function computeShares(agents: AgentInput[], reservePercent: number): AgentShare[] {
  const rows = agents.map((a): AgentShare => {
    const leftPercent = leftPercentOf(a)
    const left = leftPercent === null ? null : leftPercent / 100
    const capacity = Math.max(0, a.capacity)
    const headroom = left === null ? 0 : left * capacity
    const reason: ExclusionReason | null = !a.installed
      ? 'not-installed'
      : !a.included
        ? 'excluded'
        : a.rejected
          ? 'rejected'
          : leftPercent === null
            ? 'unknown'
            : leftPercent < reservePercent || headroom <= 0
              ? 'reserve'
              : null
    return { agent: a.agent, left, headroom, weight: 0, reason }
  })
  const total = rows.reduce((sum, r) => sum + (r.reason ? 0 : r.headroom), 0)
  if (total > 0) for (const r of rows) r.weight = r.reason ? 0 : r.headroom / total
  return rows
}

/**
 * Largest-remainder (Hamilton) apportionment of `n` whole units by weight. Ties on the remainder
 * go to the bigger weight, then to the earlier agent, so the result is deterministic.
 */
export function largestRemainder(n: number, shares: Pick<AgentShare, 'agent' | 'weight'>[]): Map<QuotaAgent, number> {
  const out = new Map<QuotaAgent, number>(shares.map((s) => [s.agent, 0]))
  const total = shares.reduce((sum, s) => sum + Math.max(0, s.weight), 0)
  if (n <= 0 || total <= 0) return out
  const exact = shares.map((s, i) => ({ s, i, q: (n * Math.max(0, s.weight)) / total }))
  let given = 0
  for (const e of exact) {
    const whole = Math.floor(e.q + 1e-9)
    out.set(e.s.agent, whole)
    given += whole
  }
  const order = exact
    .filter((e) => e.s.weight > 0)
    .sort((a, b) => b.q - Math.floor(b.q + 1e-9) - (a.q - Math.floor(a.q + 1e-9)) || b.s.weight - a.s.weight || a.i - b.i)
  for (let k = 0; given < n && order.length > 0; k++, given++) {
    const agent = order[k % order.length].s.agent
    out.set(agent, (out.get(agent) ?? 0) + 1)
  }
  return out
}

export interface PlanTask {
  id: string
  size?: TaskSize
}

/** A pending checkout without a reusable pane reserves one new slot. */
export function hasLaunchRoom(panes: Workspace['panes'], statuses: Record<string, AgentStatus> | undefined,
  pending: QuotaAgent[], agent: QuotaAgent, maxParallel: number): boolean {
  const live = panes.filter((p) => p.agent === agent && statuses?.[p.id] !== 'exited').length
  return panes.length + pending.length < MAX_PANES &&
    live + pending.filter((a) => a === agent).length < maxParallel
}

export interface AccountCapacity {
  id?: string
  headroom: number
  idle: boolean
}

/** Pack large cards first. Each step gives the next card to the account
 * furthest below its share of the units considered so far. Input order
 * breaks ties (headroom, preferred account, stable id), never pane order. */
export function assignAccounts(tasks: { id: string; units: number }[], accounts: AccountCapacity[],
  committed?: ReadonlyMap<string, number>): Map<string, string> {
  const total = accounts.reduce((sum, a) => sum + a.headroom, 0)
  const ids = new Map<string, string>()
  if (!total) return ids
  const assigned = new Map(committed)
  let units = accounts.reduce((sum, a) => sum + (a.id ? assigned.get(a.id) ?? 0 : 0), 0)
  for (const task of [...tasks].sort((a, b) => b.units - a.units)) {
    units += task.units
    let best: string | undefined
    let gap = -Infinity
    for (const a of accounts) {
      if (!a.id) continue
      const deficit = units * a.headroom / total - (assigned.get(a.id) ?? 0)
      if (deficit > gap + 1e-9) {
        best = a.id
        gap = deficit
      }
    }
    if (!best) continue
    ids.set(task.id, best)
    assigned.set(best, (assigned.get(best) ?? 0) + task.units)
  }
  return ids
}

export interface Plan {
  codexAccounts?: AccountCapacity[]
  /** Selected Codex account by task, when known. */
  accountIds?: Map<string, string>
  /** Task id → agent, or null when no agent has quota for it. */
  assignments: Map<string, QuotaAgent | null>
  /** Tasks per agent. */
  counts: Map<QuotaAgent, number>
  /** Units per agent actually assigned, and the targets they were packed against. */
  units: Map<QuotaAgent, number>
  targets: Map<QuotaAgent, number>
  shares: AgentShare[]
}

/**
 * Splits tasks across agents in proportion to headroom. Each task weighs SIZE_UNITS[size] (1 when
 * sizes are off); the total is apportioned by largest remainder, then tasks are packed greedily,
 * biggest first, onto the agent furthest below its target. With equal sizes this reproduces the
 * largest-remainder counts exactly.
 */
export function allocate(
  tasks: PlanTask[],
  agents: AgentInput[],
  opts: { reservePercent: number; useSizes?: boolean }
): Plan {
  const shares = computeShares(agents, opts.reservePercent)
  const eligible = shares.filter((s) => !s.reason)
  const unitsOf = (t: PlanTask): number => (opts.useSizes ? SIZE_UNITS[t.size ?? 'M'] : 1)
  const totalUnits = tasks.reduce((sum, t) => sum + unitsOf(t), 0)
  const targets = largestRemainder(totalUnits, eligible)
  const units = new Map<QuotaAgent, number>(eligible.map((s) => [s.agent, 0]))
  const counts = new Map<QuotaAgent, number>(eligible.map((s) => [s.agent, 0]))
  const assignments = new Map<string, QuotaAgent | null>(tasks.map((t) => [t.id, null]))
  if (eligible.length > 0) {
    const order = tasks.map((t, i) => ({ t, i, u: unitsOf(t) })).sort((a, b) => b.u - a.u || a.i - b.i)
    for (const { t, u } of order) {
      let best = eligible[0]
      let bestGap = -Infinity
      for (const s of eligible) {
        const gap = (targets.get(s.agent) ?? 0) - (units.get(s.agent) ?? 0)
        if (gap > bestGap + 1e-9 || (Math.abs(gap - bestGap) <= 1e-9 && s.weight > best.weight)) {
          best = s
          bestGap = gap
        }
      }
      assignments.set(t.id, best.agent)
      units.set(best.agent, (units.get(best.agent) ?? 0) + u)
      counts.set(best.agent, (counts.get(best.agent) ?? 0) + 1)
    }
  }
  return { assignments, counts, units, targets, shares }
}

/**
 * Auto-dispatch: of the agents that can take a task right now, the one whose share of dispatched
 * work is furthest below its target ratio. An agent already at or above its share gets nothing, so
 * a nearly exhausted agent is not handed more than its fraction just because it is idle first.
 */
export function pickAgent(
  shares: AgentShare[],
  dispatched: Partial<Record<QuotaAgent, number>>,
  candidates: QuotaAgent[],
  units = 1
): QuotaAgent | null {
  const total = Object.values(dispatched).reduce((sum, n) => sum + (n ?? 0), 0) + units
  let best: QuotaAgent | null = null
  let bestGap = 0
  for (const s of shares) {
    if (s.reason || s.weight <= 0 || !candidates.includes(s.agent)) continue
    const gap = s.weight * total - (dispatched[s.agent] ?? 0)
    if (gap > bestGap + 1e-9) {
      best = s.agent
      bestGap = gap
    }
  }
  return best
}
