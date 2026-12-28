import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_QUOTA_SETTINGS, type CodexAccountQuota, type QuotaReadings } from '@shared/features/quota'
import { estimateReserve, recordSamples, MAX_SAMPLES, type History } from './forecast'
import { forecastText } from './format'
import { useStore } from '../../store'
import { refresh, updateSettings, useQuota } from './store'
import { setAutoDispatch } from './dispatch'

const minute = 60_000
const start = Date.UTC(2026, 11, 26)
const reset = start + 60 * minute
const manual = DEFAULT_QUOTA_SETTINGS.manual

function reading(at: number, used: number, id = 'a'): CodexAccountQuota {
  return {
    agent: 'codex', account: { id, label: 'Name' }, observedAt: start + at * minute,
    source: 'codex-live', stale: false, rejected: false, weekly: { usedPercent: used, resetsAt: reset }, fiveHour: null
  }
}
function snapshot(codex: CodexAccountQuota): QuotaReadings {
  return { codex, claude: { ...codex, agent: 'claude', account: undefined, source: 'unknown' } }
}
function add(history: History, r: CodexAccountQuota): History {
  return recordSamples(history, snapshot(r), manual, r.observedAt!)
}
const first = add({}, reading(0, 60))
const two = add(first, reading(7, 67))
const last = reading(15, 75)
const now = last.observedAt!
const three = add(two, last)
function estimate(history: History, r = last, at = now, reserve = 10) {
  return estimateReserve(history, r, 'weekly', r.weekly, reserve, at)
}

test('three distinct observations over 15 minutes with an increase are required', () => {
  assert.equal(estimate(add(first, last)), null)
  assert.equal(estimate(add(add(first, reading(0, 60)), last)), null)
  assert.equal(estimate(add(two, reading(14, 74)), reading(14, 74)), null)
  const flat = add(add(first, reading(7, 60)), reading(15, 60))
  assert.equal(estimate(flat, reading(15, 60)), null)
  const result = estimate(three)
  assert.deepEqual(result, { at: start + 30 * minute, spanMs: 15 * minute })
  assert.match(forecastText(result!, 10), /estimate.*10%.*15m/i)
  assert.equal(estimate(three, last, now, 25), null)
})

test('a projection at or after reset never promises a crossing', () => {
  for (const used of [62, 67.5]) {
    const r = reading(15, used)
    const result = estimate(add(add(first, reading(7, 61)), r), r)
    assert.deepEqual(result, { at: null, spanMs: 15 * minute })
    assert.match(forecastText(result!, 10), /estimate.*before reset.*15m/i)
  }
})

test('reset, source change, account change, a drop or a missing reading break the series', () => {
  for (const patch of [
    { source: 'manual' }, { source: 'unknown' }, { source: 'codex-log' }, { stale: true },
    { signedOut: true }, { observedAt: null }, { weekly: null }, { weekly: { usedPercent: 70, resetsAt: null } },
    { weekly: { usedPercent: 80, resetsAt: reset + 1 } }, { weekly: { usedPercent: 74, resetsAt: reset } },
    { account: { id: 'b', label: 'Name' } }, { fiveHour: last.weekly, weekly: null }
  ] as Partial<CodexAccountQuota>[]) {
    const r = { ...reading(16, 80), ...patch }
    const broken = recordSamples(three, snapshot(r), manual, now + minute)
    assert.equal(estimate(broken, r, now + minute), null)
    assert.equal(estimate(add(broken, reading(17, 81)), reading(17, 81), now + 2 * minute), null)
  }
  assert.deepEqual(recordSamples(three, snapshot(last), { ...manual, codex: 0 }, now), {})
  assert.deepEqual(recordSamples(three, snapshot(last), manual, reset), {})
  assert.deepEqual(recordSamples(three, null, manual, now), {})
  assert.equal(estimate(three, last, now + 20 * minute), null)
  assert.equal(estimate(three, last, reset), null)
  assert.equal(estimate(three, reading(15, 75, 'b')), null)
  assert.deepEqual(recordSamples(three, snapshot({ ...last, source: 'claude-usage' }), manual, now), {})
  assert.deepEqual(recordSamples(three, snapshot({ ...last, weekly: { usedPercent: 75, resetsAt: null } }), manual, now), {})
})

test('an inactive or renamed model window never inherits a projection from another pool', () => {
  let samples: History = {}
  for (const at of [0, 7, 15]) {
    const r = reading(at, 60 + at)
    const readings = snapshot({ ...r, stale: true })
    readings.antigravity = { ...r, agent: 'antigravity', source: 'antigravity-usage',
      groups: [{ id: at === 15 ? 'other' : 'group', label: 'Pool', limits: [
        { id: 'week', label: 'Weekly', kind: 'weekly', status: 'active', window: r.weekly },
        { id: 'disabled', label: 'Disabled', kind: 'weekly', status: 'disabled', window: r.weekly }
      ] }] }
    samples = recordSamples(samples, readings, manual, r.observedAt!)
  }
  assert.deepEqual(Object.values(samples).map((s) => s.points.length), [1])
})

test('history is bounded, ignores cached duplicates and cannot persist account labels or errors', () => {
  let samples: History = {}
  for (let i = 0; i < MAX_SAMPLES + 5; i++) samples = add(samples, reading(i / 10, i / 10))
  assert.equal(Object.values(samples)[0].points.length, MAX_SAMPLES)
  assert.deepEqual(add(three, last), three)
  assert.doesNotMatch(JSON.stringify(three), /Name|label|error/)
  assert.deepEqual(add(JSON.parse(JSON.stringify(two)), last), three)
})

test('switching the default breaks the trend even if both accounts remain listed', () => {
  const other = reading(15, 35, 'b')
  const switched = { ...snapshot(other), codexAccounts: [other, last] }
  assert.equal(estimate(recordSamples(three, switched, manual, now)), null)
})

test('refresh and auto-dispatch save only sample data, manual settings and failed reads clear it', async (t) => {
  const time = Date.now()
  const r = { ...last, observedAt: time, weekly: { usedPercent: 61, resetsAt: time + minute } }
  let saved: { quotaSamples?: History } = {}
  let fail = false
  const before = useStore.getState()
  const quota = useQuota.getState()
  const prior = globalThis.window
  t.after(() => {
    useStore.setState(before)
    useQuota.setState(quota)
    Object.assign(globalThis, { window: prior })
  })
  useStore.setState({ activeWorkspaceId: 'w', workspaces: [{
    id: 'w', name: 'w', path: '.', panes: [], tasks: [], layout: null, autoArrange: true
  }] })
  useQuota.setState({ settingsLoaded: true })
  Object.assign(globalThis, { window: { api: { quota: {
    read: async () => { if (fail) throw Error('offline'); return snapshot(r) },
    saveSettings: (value: typeof saved) => { saved = value }
  } } } })
  await refresh()
  const points = saved.quotaSamples
  assert.equal(Object.values(points!)[0].points.length, 1)
  assert.doesNotMatch(JSON.stringify(saved), /Name|label|error/)
  setAutoDispatch('w', false)
  assert.deepEqual(saved.quotaSamples, points)
  updateSettings({ manual: { ...manual, codex: 45 } })
  assert.deepEqual(saved.quotaSamples, {})
  updateSettings({ manual })
  await refresh()
  fail = true
  await refresh()
  assert.deepEqual(saved.quotaSamples, {})
})
