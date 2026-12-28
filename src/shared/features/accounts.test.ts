import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fallbackPlan, markSpent, nextFallback, recoverBackups } from './accounts'
import type { CodexAccountQuota } from './quota'

const accounts = [{ id: 'default' }, { id: 'work' }]

test('only live headroom restores legacy flags and fresh failures have a cooldown', () => {
  const plan = { order: ['work'], automatic: true, spent: ['work'] }
  const live: CodexAccountQuota = { agent: 'codex', account: { id: 'work', label: 'work' },
    source: 'codex-live', stale: false, rejected: false, observedAt: Date.now(),
    fiveHour: { usedPercent: 46, resetsAt: null }, weekly: null }
  for (const patch of [{ stale: true }, { rejected: true }, { source: 'codex-log' as const },
    { weekly: { usedPercent: 100, resetsAt: null } }, { fiveHour: null }]) {
    assert.equal(recoverBackups(plan, [{ ...live, ...patch }]), plan)
  }
  const recovered = recoverBackups(plan, [live])
  assert.equal(nextFallback(recovered, 'other'), 'work')
  const fresh = markSpent(recovered, 'work')!
  assert.equal(recoverBackups(fresh, [live]), fresh)
  assert.deepEqual(recoverBackups(fresh, [{ ...live, observedAt: Date.now()+300_000 }]), recovered)
})

test('missing or empty backup settings always require a manual choice', () => {
  const off = { order: [], automatic: false }
  assert.deepEqual(fallbackPlan(undefined, accounts), off)
  assert.deepEqual(fallbackPlan({ order: ['deleted'], automatic: true }, accounts), off)
  assert.equal(fallbackPlan({ order: ['work'] }, accounts).automatic, false)
})

test('backup order skips deleted, foreign and duplicate accounts and never wraps', () => {
  const plan = fallbackPlan({ order: ['work', 'foreign', 'work', 'default'], automatic: true }, accounts)
  assert.deepEqual(plan, { order: ['work', 'default'], automatic: true })
  assert.equal(nextFallback(plan, 'other'), 'work')
  assert.equal(nextFallback(plan, 'work'), 'default')
  assert.equal(nextFallback(markSpent(plan, 'work')!, 'default'), undefined)
})

test('an initial account at the end still tries every backup once across restarts', () => {
  const order = ['acc3', 'code', 'work', 'phuc']
  let plan = fallbackPlan({ order, automatic: true }, order.map((id) => ({ id })))
  for (const [current, next] of [['phuc', 'acc3'], ['acc3', 'code'], ['code', 'work'], ['work', undefined]] as const) {
    assert.equal(nextFallback(plan, current), next)
    plan = fallbackPlan(JSON.parse(JSON.stringify(markSpent(plan, current))), order.map((id) => ({ id })))
  }
  assert.equal(nextFallback({ order: ['phuc'], automatic: true }, 'phuc'), undefined)
})
