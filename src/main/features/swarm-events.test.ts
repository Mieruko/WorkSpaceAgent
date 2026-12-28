import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Swarm, SwarmEvent, SwarmMemberState, SwarmMessage } from '@shared/features/swarm'
import { joinUpdates } from './swarm-events'

const message = (id: string, text = ''): SwarmEvent => ({ type: 'message', message: { id, swarmId: 's', from: 'a', to: 'b', text, at: 1, delivered: false } as SwarmMessage })
const member = (paneId: string, pending: number, swarmId = 's'): SwarmEvent => ({ type: 'member', state: { swarmId, paneId, name: paneId, activity: 'idle', pending } as SwarmMemberState })
function setup() {
  const sent: SwarmEvent[] = []
  const timers: Array<() => void> = []
  return { sent, timers, push: joinUpdates((event) => sent.push(event), (fn) => timers.push(fn)) }
}

test('a burst leaves as one event with the newest state of each message and member, in their first order', () => {
  const { sent, timers, push } = setup()
  for (let i = 0; i < 600; i++) push(message('m' + i, 'queued'))
  push(member('lead', 600))
  push(message('m1', 'sent'))
  push(member('lead', 599))
  push(member('lead', 1, 'other swarm'))
  assert.deepEqual([sent.length, timers.length], [0, 1])
  timers[0]()
  assert.equal(sent.length, 1)
  const [event] = sent
  assert.ok(event.type === 'updates')
  assert.equal(event.messages.length, 600)
  assert.deepEqual(event.messages.slice(0, 3).map((m) => [m.id, m.text]), [['m0', 'queued'], ['m1', 'sent'], ['m2', 'queued']])
  assert.deepEqual(event.members.map((m) => [m.swarmId, m.pending]), [['s', 599], ['other swarm', 1]])
})

test('any other event keeps its place after the updates before it, and the old timer sends nothing twice', () => {
  const { sent, timers, push } = setup()
  const swarm = { id: 's' } as Swarm
  push(message('m'))
  push({ type: 'swarm', swarm })
  push({ type: 'removed', swarmId: 's' })
  assert.deepEqual(sent.map((e) => e.type), ['updates', 'swarm', 'removed'])
  timers[0]()
  assert.equal(sent.length, 3)
  push(member('lead', 0))
  assert.equal(timers.length, 2)
  timers[1]()
  assert.deepEqual(sent.map((e) => e.type), ['updates', 'swarm', 'removed', 'updates'])
})
