import type { AgentQuota, QuotaGroup, QuotaWindow } from '@shared/features/quota'

/** Parse every TSV row from `agy -p /usage`, including disabled limits. */
export function parseAntigravityUsage(stdout: string, now = Date.now()): AgentQuota {
  const groups = new Map<string, QuotaGroup>()
  const clean = stdout.replace(/\x1b\[[0-9;]*m/g, '')
  for (const line of clean.split(/\r?\n/)) {
    const [name, label, value, reset] = line.split('\t').map((p) => p.trim())
    if (!name || !label || value === undefined) continue
    const match = value.match(/^(\d+(?:\.\d+)?)\s*%$/)
    const remaining = match ? Number(match[1]) : null
    const disabled = /^disabled$/i.test(value)
    // Ignore headers and diagnostics; malformed values remain visibly unknown.
    if (!disabled && remaining === null && !/limit|quota/i.test(label)) continue
    const kind = /five[ -]hour|5[ -]hour/i.test(label) ? 'five-hour'
      : /weekly|seven[ -]day|7[ -]day/i.test(label) ? 'weekly' : 'other'
    const resetsAt = reset ? Date.parse(reset) : NaN
    const valid = remaining !== null && remaining >= 0 && remaining <= 100
    const window: QuotaWindow | null = valid ? {
      usedPercent: 100 - remaining,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null
    } : null
    let group = groups.get(name)
    if (!group) {
      group = { id: name, label: name, limits: [] }
      groups.set(name, group)
    }
    const limit = { id: label, label, kind, status: disabled ? 'disabled' : valid ? 'active' : 'unknown', window } as QuotaGroup['limits'][number]
    const existing = group.limits.findIndex((l) => l.id === label)
    if (existing >= 0) group.limits[existing] = limit
    else group.limits.push(limit)
  }
  if (!groups.size) throw new Error('Antigravity /usage returned no recognizable quota groups')
  // Keep the original Gemini fields for older consumers. Other pools must not reject Gemini.
  const gemini = [...groups.values()].find((g) => /^gemini models$/i.test(g.label))
  const fiveHour = gemini?.limits.find((l) => l.kind === 'five-hour')?.window ?? null
  const weekly = gemini?.limits.find((l) => l.kind === 'weekly')?.window ?? null
  return {
    agent: 'antigravity', fiveHour, weekly, groups: [...groups.values()],
    source: 'antigravity-usage', observedAt: now, stale: false,
    rejected: [fiveHour, weekly].some((w) => w !== null && w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now)),
    plan: null
  }
}
