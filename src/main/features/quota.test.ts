import assert from 'node:assert/strict'
import { test } from 'node:test'
import { watchPanes, withEvent } from './quota'

test('a failed Claude read after restart preserves the expired saved window for dispatch', () => {
  const resetsAt = Date.now() - 1000
  const fiveHour = { usedPercent: 100, resetsAt }
  const weekly = { usedPercent: 25, resetsAt: resetsAt + 60_000 }
  const reading = withEvent({ agent: 'claude', source: 'claude-usage', stale: true, error: 'offline',
    observedAt: resetsAt - 1000, rejected: true, fiveHour, weekly })
  assert.deepEqual(reading.fiveHour, { usedPercent: 100, resetsAt, resetPending: true })
  assert.deepEqual(reading.weekly, weekly)
  assert.equal(reading.rejected, false)
})

test('pane limits include the live account and throttle repeated output per account', () => {
  let output!: (id: string, text: string) => void
  const sent: unknown[][] = []
  const reading = watchPanes({
    ptys: {
      addOutputListener: (listener: typeof output) => { output = listener },
      addStartListener: () => {},
      info: (id: string) => ({ agent: id === 'c' ? 'claude' : 'antigravity' }),
      accountId: (pane: string) => pane === 'q' ? 'B' : 'A'
    },
    send: (...args: unknown[]) => sent.push(args)
  } as unknown as import('../context').MainContext)
  output('c', 'Usage limit reached')
  assert.deepEqual(sent, [], 'Claude uses the confirmed report only')
  for (const id of ['p', 'p', 'q']) output(id, 'Usage limit reached')
  assert.deepEqual(sent, [['quota:limit-hit', 'antigravity', 'A'], ['quota:limit-hit', 'antigravity', 'B']])
  reading()
  output('p', 'Usage limit reached')
  assert.equal(sent.length, 3, 'a hit after a fresh request must reach the waiting pane, even within the throttle')
})
