import type { AgentQuota, QuotaReadings, QuotaSettings, QuotaWindow } from '@shared/features/quota'
import { accountReadings, quotaWindows } from './groups'

// Reject two-point spikes and short bursts. Three background polls fit within a 15-minute gap.
const MIN_READINGS = 3
const MIN_SPAN_MS = 15 * 60_000
const MAX_GAP_MS = 15 * 60_000
export const MAX_SAMPLES = 60
const MAX_WINDOWS = 128

type Point = { at: number; used: number }
type Series = { source: AgentQuota['source']; resetsAt: number; preferred: boolean; points: Point[] }
export type History = Record<string, Series>
export type Forecast = { at: number | null; spanMs: number }

function key(r: AgentQuota, id: string): string {
  return JSON.stringify([r.agent, r.account?.id, id])
}

function valid(r: AgentQuota, w: QuotaWindow | null, now: number): w is QuotaWindow & { resetsAt: number } {
  return !!r.account?.id && !r.stale && !r.signedOut && !r.error && r.source.startsWith(r.agent + '-') &&
    r.observedAt !== null && r.observedAt <= now && now - r.observedAt < MAX_GAP_MS &&
    !!w && Number.isFinite(w.resetsAt) && w.resetsAt !== null && w.resetsAt > now &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100
}

// Reconstruct from numbers only, including after a restart with an old or malformed settings file.
function pointsFor(series: Series | undefined, r: AgentQuota, w: QuotaWindow): Point[] {
  if (series?.source !== r.source || series.resetsAt !== w.resetsAt || !Array.isArray(series.points)) return []
  const points: Point[] = []
  for (const p of series.points.slice(-MAX_SAMPLES)) {
    if (!Number.isFinite(p?.at) || !Number.isFinite(p.used) || p.used < 0 || p.used > 100) return []
    const prev = points.at(-1)
    if (prev && (prev.at >= p.at || p.at - prev.at >= MAX_GAP_MS || prev.used > p.used)) return []
    points.push({ at: p.at, used: p.used })
  }
  return points
}

/** Each snapshot replaces the set of accounts/windows. Missing readings cannot revive old trends. */
export function recordSamples(previous: History, readings: QuotaReadings | null, manual: QuotaSettings['manual'], now: number): History {
  const next: History = {}
  let count = 0
  for (const r of accountReadings(readings)) {
    if (manual[r.agent] != null) continue
    const preferred = r.account?.id === readings?.[r.agent]?.account?.id
    for (const { id, window: w } of quotaWindows(r)) {
      if (!valid(r, w, now)) continue
      if (++count > MAX_WINDOWS) return next
      const k = key(r, id)
      const points = previous[k]?.preferred === preferred ? pointsFor(previous[k], r, w) : []
      const last = points.at(-1)
      const at = r.observedAt!
      const used = w.usedPercent
      if (last && (used < last.used || at < last.at || at - last.at >= MAX_GAP_MS ||
        (at === last.at && used !== last.used))) points.length = 0
      if (points.at(-1)?.at !== at) points.push({ at, used })
      next[k] = { source: r.source, resetsAt: w.resetsAt, preferred, points: points.slice(-MAX_SAMPLES) }
    }
  }
  return next
}

/** Linear rate over uninterrupted observations. A null time means no crossing before reset. */
export function estimateReserve(history: History, r: AgentQuota, id: string, w: QuotaWindow | null,
  reserve: number, now: number): Forecast | null {
  if (!valid(r, w, now)) return null
  const points = pointsFor(history[key(r, id)], r, w)
  if (points.length < MIN_READINGS) return null
  const first = points[0]
  const last = points.at(-1)!
  const spanMs = last.at - first.at
  const rise = last.used - first.used
  const remaining = 100 - last.used - reserve
  if (last.at !== r.observedAt || last.used !== w.usedPercent || spanMs < MIN_SPAN_MS || rise <= 0 || remaining <= 0) return null
  const at = last.at + Math.ceil(remaining * spanMs / rise)
  if (at <= now) return null
  return { at: at < w.resetsAt ? at : null, spanMs }
}
