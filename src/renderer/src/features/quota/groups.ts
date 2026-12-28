import type { AgentQuota, QuotaGroup, QuotaReadings, QuotaWindow } from '@shared/features/quota'
import { effectiveUsed, reportedUsed } from './allocate'

export function selectedQuotaGroup(reading: AgentQuota | null, selected: string | null): QuotaGroup | null {
  const groups = reading?.groups ?? []
  // A removed selection stays unknown until the user chooses a current pool.
  if (selected) return groups.find((g) => g.id === selected) ?? null
  return groups.find((g) => /^gemini models$/i.test(g.label)) ?? groups[0] ?? null
}

export function groupUsage(group: QuotaGroup | null, now: number): { used: number | null; rejected: boolean } {
  const known = (group?.limits ?? []).flatMap((l) => {
    const used = l.status === 'active' ? effectiveUsed(l.window, now) : null
    return used === null ? [] : [used]
  })
  return { used: known.length ? Math.max(...known) : null, rejected: known.some((u) => u >= 100) }
}

/** An expired limit stops constraining the split, but is not a measurement of the new window. */
export function reportedGroupUsed(group: QuotaGroup, now: number): number | null {
  let highest: number | null = null
  for (const limit of group.limits) {
    const used = limit.status === 'active' ? reportedUsed(limit.window, now) : null
    if (used !== null && (highest === null || used > highest)) highest = used
  }
  return highest
}

export interface QuotaReset {
  id: string
  agent: AgentQuota['agent']
  accountLabel?: string
  label: string
  resetsAt: number
  used: number
  stale: boolean
}

/** The preferred Codex reading is also in the accounts list. Count it once. */
export function accountReadings(readings: QuotaReadings | null): AgentQuota[] {
  if (!readings) return []
  const accounts = readings.codexAccounts ?? []
  const preferred = readings.codex
  const includePreferred = !accounts.length || (preferred.account && !accounts.some((r) => r.account.id === preferred.account?.id))
  return [readings.claude, ...(includePreferred ? [preferred] : []), ...accounts,
    ...(readings.antigravity ? [readings.antigravity] : [])]
}

export function quotaWindows(r: AgentQuota): { id: string; label: string; window: QuotaWindow | null; groupId?: string }[] {
  if (!r.groups?.length) return [
    { id: 'five-hour', label: '5-hour', window: r.fiveHour },
    { id: 'weekly', label: 'Weekly', window: r.weekly }
  ]
  return r.groups.flatMap((g) => g.limits.filter((l) => l.status === 'active').map((l) => ({
    id: JSON.stringify([g.id, l.id, l.kind]), groupId: g.id, label: `${g.label} · ${l.label}`, window: l.window
  })))
}

export function upcomingResets(readings: (AgentQuota | null | undefined)[], now: number): QuotaReset[] {
  return readings.flatMap((r) => {
    if (!r) return []
    return quotaWindows(r).flatMap(({ id, label, window: w }) => w?.resetsAt && w.resetsAt > now ? [{
      id: `${r.agent}:${r.account?.id ? `${r.account.id}:` : ''}${id}`, agent: r.agent,
      accountLabel: r.account?.label, label, resetsAt: w.resetsAt, used: effectiveUsed(w, now)!, stale: r.stale
    }] : [])
  }).sort((a, b) => a.resetsAt - b.resetsAt)
}
