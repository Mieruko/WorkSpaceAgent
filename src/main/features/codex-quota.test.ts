import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { readCodexLimits } from '../agent-models'
import { CodexQuotaReader, parseCodexLimits } from './codex-quota'

const response = (used: number, reset?: number) => ({
  rateLimits: { limitId: 'codex', primary: { usedPercent: used, windowDurationMins: 300, resetsAt: reset } }
})

test('live account request initializes and reads limits without starting a thread', async () => {
  const child = spawn(process.execPath, ['-e', `
    require('readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id } = JSON.parse(line)
      if (method === 'initialized') return
      if (method === 'initialize') return console.log(JSON.stringify({ id, result: {} }))
      if (method !== 'account/rateLimits/read') process.exit(2)
      console.log(JSON.stringify({ id, result: ${JSON.stringify(response(21))} }))
    })
  `], { windowsHide: true, stdio: 'pipe' })
  assert.equal(parseCodexLimits(await readCodexLimits(child)).fiveHour?.usedPercent, 21)
})

test('plan windows stay distinct from model limits and optional paid credits', () => {
  const quota = parseCodexLimits({
    rateLimits: { limitId: 'premium', primary: { usedPercent: 100 } },
    rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 17, windowDurationMins: 10080, resetsAt: 2000 },
      credits: { hasCredits: false }
    } }, ordinaryUsageAllowed: true
  }, 1234)
  assert.equal(quota.fiveHour, null)
  assert.deepEqual(quota.weekly, { usedPercent: 17, resetsAt: 2000000 })
  assert.equal(quota.rejected, false)
  assert.equal(quota.observedAt, 1234)
  assert.equal(parseCodexLimits({ ...response(25), ordinaryUsageAllowed: false }).rejected, true)
  assert.throws(() => parseCodexLimits({ rateLimits: {} }))
  assert.throws(() => parseCodexLimits({ rateLimits: { limitId: 'premium', primary: { usedPercent: 5 } } }))
})

test('reads coalesce per profile, refresh at reset, keep stale timestamps offline and recover', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000000 })
  let calls = 0
  let offline = false
  const old = parseCodexLimits(response(87), Date.now() - 23 * 3600000)
  const reader = new CodexQuotaReader(async (home) => {
    calls++
    if (offline) throw new Error('offline')
    return response(home === 'A' ? 12 : 25, 100009)
  }, async () => ({ ...old, source: 'codex-log' }))
  const a = reader.read('A', false)
  assert.equal(a, reader.read('A', true))
  assert.equal((await a).fiveHour?.usedPercent, 12)
  assert.equal((await reader.read('B', false)).fiveHour?.usedPercent, 25)
  await reader.read('A', false)
  assert.equal(calls, 2)
  t.mock.timers.tick(10000)
  await reader.read('A', false)
  assert.equal(calls, 3)
  offline = true
  const stale = await reader.read('A', true)
  assert.equal(stale.stale, true)
  assert.equal(stale.observedAt, 100010000)
  const log = await reader.read('C', false)
  assert.equal(log.source, 'codex-log')
  assert.equal(log.observedAt, old.observedAt)
  assert.equal(log.stale, true)
  offline = false
  t.mock.timers.tick(60000)
  assert.equal((await reader.read('C', false)).source, 'codex-live')
})
