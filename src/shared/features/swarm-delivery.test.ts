import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checksOf, messageSettled, messageStatus, type SwarmDeliveryState } from './swarm-delivery'
import type { SwarmMessage } from './swarm'

const to = (...states: SwarmDeliveryState[]): SwarmMessage => ({ id: 'm', swarmId: 's', from: 'user', to: 'all', text: 'x', at: 1, delivered: false,
  deliveries: Object.fromEntries(states.map((state, i) => [`p${i}`, { state, at: 1 }])) })

test('one answer never speaks for the team', () => {
  assert.equal(messageStatus(to('answered', 'answered')), 'answered')
  for (const other of ['queued', 'sending'] as const) assert.equal(messageStatus(to('answered', other)), 'queued')
  assert.equal(messageStatus(to('answered', 'sent')), 'delivered')
  assert.equal(messageStatus(to('answered', 'working')), 'processing')
  assert.equal(messageStatus(to('answered', 'dropped')), 'delivered')
  assert.equal(messageStatus(to('dropped', 'dropped')), 'dropped')
})

test('a recipient that needs a look is named and keeps the message', () => {
  for (const state of ['unsent', 'unknown', 'silent', 'interrupted'] as const) {
    const m = to('answered', state)
    assert.equal(messageStatus(m), 'unconfirmed')
    assert.deepEqual(checksOf(m), ['p1'])
    assert.equal(messageSettled(m), false)
  }
  assert.equal(messageSettled(to('answered', 'ended', 'read', 'dropped')), true)
  assert.equal(messageSettled(to('answered', 'sent')), false)
})

test('messages saved before deliveries keep what they recorded', () => {
  const old = { ...to(), deliveries: undefined }
  assert.equal(messageStatus({ ...old, status: 'answered', delivered: true }), 'answered')
  assert.equal(messageStatus({ ...old, delivered: true }), 'delivered')
  assert.equal(messageStatus(old), 'queued')
  assert.deepEqual(checksOf(old), [])
  assert.equal(messageSettled(old), false)
  assert.equal(messageSettled({ ...old, to: 'user' }), true)
})
