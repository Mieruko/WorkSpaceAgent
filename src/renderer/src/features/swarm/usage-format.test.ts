import assert from 'node:assert/strict'
import { test } from 'node:test'
import { budgetShare, swarmSpend, type SwarmMemberState } from '@shared/features/swarm'
import { fmtTokens, fmtUsd, spendText, usageTitle, worstQuota } from './usage-format'

const member = (swarmId: string, usd: number | undefined, tokens: number, requests = 1): SwarmMemberState => ({
  swarmId, name: 'm', paneId: 'p', activity: 'idle', pending: 0,
  usage: { context: 1, requests, input: tokens, output: 0, ...(usd !== undefined ? { usd } : {}) }
})

test('token and dollar formats', () => {
  assert.equal(fmtTokens(950), '950')
  assert.equal(fmtTokens(138_400), '138k')
  assert.equal(fmtTokens(2_345_000), '2.35M')
  assert.equal(fmtTokens(41_230_000), '41.2M')
  assert.equal(fmtUsd(3.4), '$3.40')
  assert.equal(fmtUsd(39.14), '$39.1')
})

test('swarm spend sums its own members; an unpriced model makes the dollars a lower bound', () => {
  const spend = swarmSpend([member('a', 2, 1000), member('a', undefined, 500), member('b', 50, 9)], 'a')
  assert.deepEqual(spend, { usd: 2, tokens: 1500, unpriced: true })
  assert.equal(spendText(spend, { usd: 10 }), '≥ $2.00 of $10.0 · 1.5k tokens')
  assert.equal(budgetShare({ usd: 10, tokens: 1000 }, spend), 1.5)
  assert.equal(budgetShare(undefined, spend), 0)
})

test('the Codex window closest to its limit is the one shown', () => {
  assert.deepEqual(worstQuota({ context: 0, requests: 0, input: 0, output: 0, quota5h: 82, quotaWeek: 58 }), { label: '5h', percent: 82 })
  assert.deepEqual(worstQuota({ context: 0, requests: 0, input: 0, output: 0, quota5h: 10, quotaWeek: 91 }), { label: 'week', percent: 91 })
  assert.equal(worstQuota({ context: 0, requests: 0, input: 0, output: 0 }), undefined)
  assert.match(usageTitle({ model: 'gpt-6.1-sol', context: 138_000, contextWindow: 475_000, requests: 3, input: 2e6, output: 1e4, usd: 0.4, quota5h: 82, quotaWeek: 58 }),
    /138k tokens of 475k[\s\S]*About \$0\.40[\s\S]*5-hour 82%, weekly 58%/)
})
