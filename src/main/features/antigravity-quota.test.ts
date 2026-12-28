import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAntigravityUsage } from './antigravity-quota'

const now = Date.parse('2026-10-17T02:00:00Z')
const output = [
  'Gemini Models\tWeekly Limit Remaining\t100%\t2026-10-24T02:22:25Z',
  'Gemini Models\tFive Hour Limit Remaining\t70%\t2026-10-17T07:22:25Z',
  'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-10-21T06:23:22Z',
  'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
  'Gemini 4 Argon\tGemini 4 Argon Weekly Limit\t100%\t2026-10-24T02:22:25Z'
].join('\r\n')

test('AGY keeps all three real pools and disabled limits without cross-pool rejection', () => {
  const r = parseAntigravityUsage(output, now)
  assert.equal(r.groups?.length, 3)
  assert.equal(r.fiveHour?.usedPercent, 30)
  assert.equal(r.weekly?.usedPercent, 0)
  assert.equal(r.rejected, false)
  assert.equal(r.groups?.[1].limits[0].window?.usedPercent, 100)
  assert.equal(r.groups?.[1].limits[1].status, 'disabled')
  assert.equal(r.groups?.[1].limits[1].window, null)
  assert.equal(r.groups?.[2].limits[0].kind, 'weekly')
})

test('AGY supports additional pools, ANSI, decimals, invalid timestamps, and unknown readings', () => {
  const r = parseAntigravityUsage('\x1b[32mNew Pool\tDaily Limit\t12.5%\tbad\x1b[0m\nNew Pool\tWeekly Limit\tunavailable\t\nNew Pool\tOther Limit\t120%\t', now)
  assert.equal(r.groups?.[0].limits[0].window?.usedPercent, 87.5)
  assert.equal(r.groups?.[0].limits[0].window?.resetsAt, null)
  assert.equal(r.groups?.[0].limits[0].kind, 'other')
  assert.equal(r.groups?.[0].limits[1].status, 'unknown')
  assert.equal(r.groups?.[0].limits[2].status, 'unknown')
})

test('AGY unrecognized output fails instead of replacing cached data with empty success', () => {
  assert.throws(() => parseAntigravityUsage('Please sign in'), /no recognizable quota groups/)
  assert.throws(() => parseAntigravityUsage(''), /no recognizable quota groups/)
})

test('AGY expired rejection is cleared and duplicate rows update in place', () => {
  const r = parseAntigravityUsage('Gemini Models\tWeekly Limit Remaining\t10%\t2026-10-16T00:00:00Z\nGemini Models\tWeekly Limit Remaining\t0%\t2026-10-16T00:00:00Z', now)
  assert.equal(r.rejected, false)
  assert.equal(r.groups?.[0].limits.length, 1)
})
