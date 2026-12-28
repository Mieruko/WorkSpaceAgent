import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localSlot, nextRunAfter } from './routines'

test('a local slot follows a changed time zone, skips a repeated autumn hour and normalizes a spring gap', () => {
  const original = process.env.TZ
  try {
    process.env.TZ = 'America/New_York'
    const fall = { kind: 'daily', time: '01:30' } as const
    const first = nextRunAfter(fall, Date.parse('2026-11-01T04:00Z'))
    assert.equal(first, Date.parse('2026-11-01T05:30Z'))
    assert.equal(nextRunAfter(fall, first), Date.parse('2026-11-02T06:30Z'))
    const spring = { kind: 'daily', time: '02:30' } as const
    const gap = nextRunAfter(spring, Date.parse('2026-03-08T05:00Z'))
    assert.equal(new Date(gap).getHours(), 3)
    process.env.TZ = 'Asia/Bangkok'
    assert.equal(localSlot(fall, '2026-11-01'), Date.parse('2026-10-31T18:30Z'))
    assert.equal(localSlot(spring, '2026-03-08'), Date.parse('2026-03-07T19:30Z'))
  } finally {
    if (original) process.env.TZ = original
    else delete process.env.TZ
  }
})
