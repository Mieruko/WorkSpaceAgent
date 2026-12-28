import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_QUOTA_SETTINGS, type AgentQuota } from '@shared/features/quota'
import { groupUsage, selectedQuotaGroup, upcomingResets } from './groups'
import { codexLimitHit, effective, useQuota } from './store'

const now = 1_000_000
const reading: AgentQuota = {
  agent: 'antigravity', source: 'antigravity-usage', observedAt: now, stale: false, rejected: false,
  fiveHour: null, weekly: { usedPercent: 10, resetsAt: now + 5000 },
  groups: [
    { id: 'gemini', label: 'Gemini Models', limits: [{ id: 'week', label: 'Weekly', kind: 'weekly', status: 'active', window: { usedPercent: 10, resetsAt: now + 5000 } }] },
    { id: 'claude', label: 'Claude and GPT models', limits: [
      { id: 'week', label: 'Weekly', kind: 'weekly', status: 'active', window: { usedPercent: 100, resetsAt: now + 1000 } },
      { id: 'short', label: '5-hour', kind: 'five-hour', status: 'disabled', window: null }
    ] }
  ]
}

test('pool selection defaults to Gemini, preserves missing selections, and respects reset', () => {
  assert.equal(selectedQuotaGroup(reading, null)?.id, 'gemini')
  assert.equal(selectedQuotaGroup(reading, 'missing'), null)
  const pool = selectedQuotaGroup(reading, 'claude')
  assert.deepEqual(groupUsage(pool, now), { used: 100, rejected: true })
  assert.deepEqual(groupUsage(pool, now + 1001), { used: 0, rejected: false })
})

test('effective allocation follows selected pool and keeps manual estimates', () => {
  const state = { ...useQuota.getState(), readings: { claude: { ...reading, agent: 'claude' as const }, codex: { ...reading, agent: 'codex' as const }, antigravity: reading }, settings: { ...DEFAULT_QUOTA_SETTINGS } }
  assert.equal(effective(state, 'antigravity', now).fiveHourUsed, 10)
  state.settings.antigravityQuotaGroup = 'claude'
  assert.equal(effective(state, 'antigravity', now).rejected, true)
  assert.equal(effective(state, 'antigravity', now).fiveHourUsed, 100)
  assert.equal(effective(state, 'antigravity', now + 1001).rejected, false)
  state.settings = { ...state.settings, manual: { ...state.settings.manual, antigravity: 25 } }
  assert.equal(effective(state, 'antigravity', now + 1001).fiveHourUsed, 25)
  state.settings.antigravityQuotaGroup = 'removed'
  state.settings.manual = { ...state.settings.manual, antigravity: null }
  assert.equal(effective(state, 'antigravity', now).fiveHourUsed, null)
})

test('reset schedule sorts all pools, ignores disabled/expired limits, and avoids legacy duplicates', () => {
  const events = upcomingResets([null, { ...reading, stale: true }], now)
  assert.equal(events.length, 2)
  assert.equal(events[0].resetsAt, now + 1000)
  assert.equal(events[0].stale, true)
  assert.equal(upcomingResets([reading], now + 1001).length, 1)
  assert.equal(upcomingResets([{ ...reading, groups: undefined }], now).length, 1)
})

test('Codex accounts keep separate resets and limit flags', () => {
  const primary = { ...reading, agent: 'codex' as const, groups: undefined, account: { id: 'default', label: 'Default' } }
  const secondary = { ...primary, account: { id: 'office', label: 'Office' } }
  const state = {
    ...useQuota.getState(),
    readings: { claude: { ...reading, agent: 'claude' as const }, codex: primary, codexAccounts: [primary, secondary] },
    codexLimitHits: { office: now + 1 }
  }
  assert.equal(effective(state, 'codex', now + 1).rejected, false)
  assert.equal(codexLimitHit(state, secondary, now + 1), now + 1)
  const resets = upcomingResets([primary, secondary], now)
  assert.deepEqual(resets.map((r) => r.accountLabel), ['Default', 'Office'])
  assert.equal(new Set(resets.map((r) => r.id)).size, 2)
})
