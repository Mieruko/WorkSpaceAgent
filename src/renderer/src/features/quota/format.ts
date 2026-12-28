import { useEffect, useState } from 'react'
import type { AgentQuota, QuotaReadings } from '@shared/features/quota'
import { effectiveUsed, leftPercentOf } from './allocate'
import type { AgentShare, ExclusionReason } from './allocate'
import { AGENT_NAMES, type Effective } from './store'
import type { Forecast } from './forecast'

export function accountLabel(readings: QuotaReadings | null, id: string): string {
  const account = readings?.codexAccounts?.find((r) => r.account.id === id)?.account
    ?? (readings?.codex.account?.id === id ? readings.codex.account : undefined)
  return account?.label || id
}

export const deliveryLabels = {
  sending: 'Sending…',
  submitted: 'Submitted · waiting for agent activity',
  running: 'Running',
  failed: 'Send failed',
  unknown: 'Delivery unknown'
}

/** Current time, re-rendering every `ms` so countdowns and "ago" labels stay true. */
export function useNow(ms = 15_000): number {
  const [, setNow] = useState(Date.now)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  // A new reading between ticks may be newer than the last interval callback.
  return Date.now()
}

export function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 1) return 'under a minute'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`
}

export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

export function forecastText(forecast: Forecast, reserve: number): string {
  const when = forecast.at === null ? 'unlikely before reset' : `around ${new Date(forecast.at).toLocaleString()} local time`
  return `Estimate · ${reserve}% reserve ${when} · observed for ${span(forecast.spanMs)}`
}

export function resetsIn(resetsAt: number | null | undefined, now: number): string | null {
  if (!resetsAt) return null
  return resetsAt <= now ? 'reset since this reading' : `resets in ${span(resetsAt - now)}`
}

const SOURCE: Record<AgentQuota['source'], string> = {
  'claude-usage': 'from Claude /usage',
  'claude-event': "from Claude's last rate-limit event",
  'codex-log': 'from Codex session log',
  'codex-live': 'from Codex account',
  'antigravity-usage': 'from Antigravity /usage',
  manual: 'manual',
  unknown: 'unknown'
}

/** "from Codex session log · 3m ago", "manual", "last known · from Claude /usage · 2h ago". */
export function sourceLine(e: Effective, now: number): string {
  if (e.manual !== null) return 'manual'
  return readingSourceLine(e.reading, now)
}

export function readingSourceLine(r: AgentQuota | null, now: number): string {
  if (!r || r.source === 'unknown') return 'unknown'
  const base = r.observedAt ? `${SOURCE[r.source]} · ${ago(r.observedAt, now)}` : SOURCE[r.source]
  return r.stale ? `last known · ${base}` : base
}

export function pct(x: number): string {
  const rounded = Number(x.toFixed(2))
  // Avoid displaying equality when a fractional reading rounds onto a whole-percent reserve.
  const sign = Number.isInteger(rounded) && rounded !== x ? (x < rounded ? '<' : '>') : ''
  return `${sign}${rounded}%`
}

/** Whole-percent targets must leave room for every agent with a positive share. */
export function sharePct(weight: number): string {
  if (weight > 0 && weight < 0.01) return '<1%'
  if (weight > 0.99 && weight < 1) return '>99%'
  return `${Math.round(weight * 100)}%`
}

export function reasonText(reason: ExclusionReason, reservePercent: number, headroom: number): string {
  switch (reason) {
    case 'not-installed':
      return 'Not installed'
    case 'excluded':
      return 'Excluded by you'
    case 'unknown':
      return 'Usage unknown. Enter an estimate to include it'
    case 'reserve':
      if (headroom === 0) return 'No capacity left for new work'
      return `Under the ${reservePercent}% reserve, so it gets no new work`
    case 'rejected':
      return 'Limit hit, so it gets no new work'
  }
}

/** The tighter window's name: the one that limits how much work the agent can still take. */
export function bindingWindow(e: Effective): '5-hour' | 'weekly' {
  if (e.weeklyUsed !== null && (e.fiveHourUsed === null || e.weeklyUsed > e.fiveHourUsed)) return 'weekly'
  return '5-hour'
}

/** Only exhausted, unexpired windows constrain the next usable time. */
export function limitText(reading: AgentQuota | null, group: Effective['quotaGroup'], now: number): string {
  const windows = group === undefined
    ? [{ label: '5-hour', window: reading?.fiveHour }, { label: 'weekly', window: reading?.weekly }]
    : group?.limits.filter((l) => l.status === 'active') ?? []
  const blocked = windows.filter(({ window }) => (effectiveUsed(window ?? null, now) ?? 0) >= 100)
  const names = blocked.map((l) => l.label).join(' and ')
  const label = [group?.label, names, blocked.length > 1 ? 'limits' : 'limit'].filter(Boolean).join(' ')
  // A standalone provider rejection may carry a deadline without any usage window.
  const reset = blocked.length
    ? Math.max(...blocked.map((l) => l.window?.resetsAt ?? NaN))
    : group === undefined && reading?.rejected ? reading.rejectedUntil : null
  const timing = reset != null && Number.isFinite(reset) && reset > now
    ? 'available in ' + span(reset - now)
    : 'reset unknown, refresh usage'
  return label + ' hit (' + timing + ')'
}

/** A provider-level pause says nothing about the current default's windows. */
export function paneWarning(e: Effective, now: number): string | null {
  if (e.limitHitAt === null || (e.limitHitAccountId && e.limitHitAccountId === e.reading?.account?.id)) return null
  return 'Pane reported a limit · ' + (e.limitHitAccountId ? 'another account' : 'account not known') +
    ' · ' + ago(e.limitHitAt, now) + ' · reset unknown'
}

/** "Claude has 10% of its 5-hour window left; Codex has 72%." */
export function summary(rows: { e: Effective; share: AgentShare }[], now: number): string {
  const parts: string[] = []
  let lastWindow: string | null = null
  for (const { e, share } of rows) {
    const name = e.reading?.account ? `${AGENT_NAMES[e.agent]} · ${e.reading.account.label}` : AGENT_NAMES[e.agent]
    if (share.reason === 'not-installed') continue
    if (e.rejected) {
      const warning = paneWarning(e, now)
      parts.push(warning ? AGENT_NAMES[e.agent] + ' · ' + warning : name + ' ' + limitText(e.reading, e.quotaGroup, now))
      continue
    }
    const percent = leftPercentOf(e)
    if (percent === null) {
      parts.push(`${name}'s usage is unknown`)
      continue
    }
    const window = e.manual !== null ? 'manual estimate'
      : e.quotaGroup ? `${e.quotaGroup.label} quota` : `${bindingWindow(e)} window`
    const left = pct(percent)
    parts.push(window === lastWindow ? `${name} has ${left}` : `${name} has ${left} of its ${window} left`)
    lastWindow = window
  }
  return parts.length ? `${parts.join('; ')}.` : 'No agent usage to show yet.'
}
