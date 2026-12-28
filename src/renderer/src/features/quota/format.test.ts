import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentQuota, QuotaWindow } from '@shared/features/quota'
import { computeShares } from './allocate'
import { accountLabel, limitText, pct, reasonText, sharePct, summary } from './format'

const now = Date.UTC(2026, 11, 26)
const hour = 3_600_000
const short = { usedPercent: 100, resetsAt: now + hour }
const week = { usedPercent: 100, resetsAt: now + 15 * hour }

test('quota labels keep fractional readings on the correct side of an integer reserve', () => {
  assert.equal(pct(100 - 90.01), '9.99%')
  assert.equal(pct(100 - 90), '10%')
  assert.equal(pct(100 - 89.99), '10.01%')
  assert.equal(pct(100 - 90.001), '<10%')
  assert.equal(pct(100 - 99.999), '>0%')
})

test('only zero and full shares display 0% and 100%', () => {
  assert.equal(sharePct(0), '0%')
  assert.equal(sharePct(0.000001), '<1%')
  assert.equal(sharePct(0.0099), '<1%')
  assert.equal(sharePct(0.01), '1%')
  assert.equal(sharePct(0.99), '99%')
  assert.equal(sharePct(0.996), '>99%')
  assert.equal(sharePct(1), '100%')
})

test('exhaustion at zero reserve does not claim usage is under zero', () => {
  assert.match(reasonText('reserve', 0, 0), /no capacity/i)
  assert.match(reasonText('reserve', 10, 0.0999), /under the 10% reserve/i)
})

test('summary and card agree even when a fraction to percent round trip loses precision', () => {
  for (const used of [71, 90, 90.001, 90.01, 89.99, 99.999, 100]) {
    const e = {
      agent: 'codex' as const, reading: null, manual: null, limitHitAt: null, rejected: false,
      fiveHourUsed: null, weeklyUsed: used
    }
    const [share] = computeShares([{ ...e, capacity: 1, installed: true, included: true }], 10)
    assert.equal(summary([{ e, share }], now), `Codex has ${pct(100 - used)} of its weekly window left.`)
  }
})

function describeLimit(fiveHour: QuotaWindow | null, weekly: QuotaWindow | null, group?: NonNullable<AgentQuota['groups']>[number]): string {
  const agent = group ? 'antigravity' : 'codex'
  const reading: AgentQuota = {
    agent, source: group ? 'antigravity-usage' : 'codex-live', observedAt: now, stale: false,
    rejected: true, fiveHour, weekly, groups: group ? [group] : undefined
  }
  return summary([{
    e: { agent, reading, quotaGroup: group, manual: null, limitHitAt: null, rejected: true,
      fiveHourUsed: fiveHour?.usedPercent ?? null, weeklyUsed: weekly?.usedPercent ?? null },
    share: { agent, left: 0, headroom: 0, weight: 0, reason: 'rejected' }
  }], now)
}

test('weekly rejection ignores a sooner 5-hour reset with 92% left', () => {
  assert.match(describeLimit({ ...short, usedPercent: 8 }, week), /weekly.*15h/)
})

test('5-hour rejection ignores a later nonblocking weekly reset', () => {
  assert.match(describeLimit(short, { ...week, usedPercent: 80 }), /5-hour.*1h/)
})

test('both blocking windows need the later reset regardless of order', () => {
  assert.match(describeLimit(short, week), /5-hour.*weekly.*15h/)
  assert.match(describeLimit(week, short), /5-hour.*weekly.*15h/)
})

test('missing blocking reset or unidentified limit asks for refresh', () => {
  for (const line of [describeLimit(short, { ...week, resetsAt: null }), describeLimit(null, null),
    describeLimit({ ...short, usedPercent: 8 }, null)]) {
    assert.match(line, /unknown.*refresh/i)
    assert.doesNotMatch(line, /in 1h/)
  }
})

test('expired windows no longer block, even exactly at reset', () => {
  const expired = { ...week, resetsAt: now }
  assert.match(describeLimit(expired, week), /weekly.*15h/)
  assert.doesNotMatch(describeLimit(expired, week), /5-hour/)
  assert.match(describeLimit({ ...short, resetsAt: now - 1 }, null), /unknown.*refresh/i)
})

test('Antigravity uses active limits in the selected pool only', () => {
  const limits = [
    { id: 'a', label: 'Session', kind: 'five-hour', status: 'active', window: short },
    { id: 'b', label: 'Weekly', kind: 'weekly', status: 'active', window: week },
    { id: 'c', label: 'Other', kind: 'weekly', status: 'disabled', window: { ...week, resetsAt: null } }
  ] as const
  const pool = { id: 'g', label: 'Gemini Models', limits: [...limits] }
  assert.match(describeLimit(null, null, pool), /Gemini Models.*Session.*Weekly.*15h/)
  assert.match(describeLimit(short, week, { ...pool, limits: [limits[0], { ...limits[1], window: { ...week, resetsAt: null } }] }), /unknown.*refresh/i)
})

test('an explicit rejection deadline applies only without blocking windows', () => {
  const reading: AgentQuota = {
    agent: 'claude', source: 'claude-event', observedAt: now, stale: false, rejected: true,
    rejectedUntil: now + 2 * hour, fiveHour: null, weekly: null
  }
  assert.match(limitText(reading, undefined, now), /2h/)
  assert.match(limitText({ ...reading, weekly: week }, undefined, now), /weekly.*15h/)
  assert.match(limitText({ ...reading, rejectedUntil: now }, undefined, now), /unknown.*refresh/i)
})

test('planned account label follows ID even when the preferred account differs', () => {
  const claude: AgentQuota = {
    agent: 'claude', source: 'unknown', observedAt: null, stale: false,
    rejected: false, fiveHour: null, weekly: null
  }
  const codex = { ...claude, agent: 'codex' as const, account: { id: 'A', label: 'Primary' } }
  const backup = { ...codex, account: { id: 'B', label: 'Backup' } }
  const readings = { claude, codex, codexAccounts: [codex, backup] }
  assert.equal(accountLabel(readings, 'B'), 'Backup')
  assert.equal(accountLabel({ claude, codex }, 'A'), 'Primary')
  assert.equal(accountLabel(readings, 'removed'), 'removed')
})
