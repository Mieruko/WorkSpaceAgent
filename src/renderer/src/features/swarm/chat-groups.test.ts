import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Swarm, SwarmMessage } from '@shared/features/swarm'
import { chatGroups, composerTargets, deliveryLabel, deliverySummary, pairKey } from './chat-groups'
import { memberColors } from './colors'
import { repeatGuard } from './presentation'

const swarm = {
  id: 's', workspaceId: 'w', root: '.', mission: 'm', status: 'running', boardSlug: 'b', createdAt: 0,
  members: [
    { paneId: '1', name: 'Lead', role: 'coordinator', agent: 'codex' },
    { paneId: '2', name: 'Atlas', role: 'builder', agent: 'claude' },
    { paneId: '3', name: 'Nova', role: 'reviewer', agent: 'claude' }
  ]
} as Swarm

let n = 0
const msg = (from: string, to: string, at: number): SwarmMessage =>
  ({ id: `m${n++}`, swarmId: 's', from, to, text: `${from}->${to}`, at, delivered: true }) as SwarmMessage

test('Run again waits for every receipt, even with a stale answered status', () => {
  const message = msg('user', 'all', 1)
  message.status = 'answered'
  for (const state of ['queued', 'sending', 'sent', 'working', 'unknown', 'silent', 'unsent', 'interrupted', 'ended', 'read', 'dropped', 'answered'] as const) {
    message.deliveries = { 1: { state: 'answered', at: 1 }, 2: { state, at: 1 }, 3: { state: 'read', at: 1 } }
    const blocked = repeatGuard(swarm, { messages: [message], members: [] })
    const pending = !['ended', 'read', 'dropped', 'answered'].includes(state)
    assert.equal(blocked(message), pending, state)
    assert.equal(blocked({ to: 'Atlas', text: message.text }), pending, state)
    assert.equal(blocked({ to: 'Lead', text: message.text }), false, state)
  }
})

test('an older shortcut cannot repeat a pending skill, even from another thread', () => {
  const prior = { ...msg('user', 'all', 1), text: '/review dates' }
  const latest = { ...msg('user', 'Lead', 2), text: prior.text, deliveries: { 1: { state: 'sending' as const, at: 2 } } }
  const blocked = repeatGuard(swarm, { messages: [prior, latest], members: [] })
  assert.ok(blocked(prior))
  assert.ok(blocked({ to: 'Lead', text: ' /review dates ' }))
  assert.ok(!blocked({ to: 'Atlas', text: prior.text }))
  assert.ok(!blocked({ to: 'Lead', text: '/review names' }))
  assert.ok(!repeatGuard(swarm, { messages: [{ ...latest, swarmId: 'other' }], members: [] })(prior))
})

test('messages are split into You, Everyone and one thread per pair, each oldest first', () => {
  const messages = [
    msg('Lead', 'Atlas', 30), msg('user', 'Lead', 10), msg('Atlas', 'Lead', 40),
    msg('Nova', 'Atlas', 50), msg('Lead', 'all', 20), msg('Lead', 'user', 60), msg('user', 'all', 5)
  ]
  const groups = chatGroups(swarm, messages)
  const by = Object.fromEntries(groups.map((g) => [g.key, g]))
  assert.deepEqual(groups.map((g) => g.key), ['all', 'user', 'team', pairKey('Atlas', 'Nova'), pairKey('Lead', 'Atlas')])
  assert.deepEqual(by.all.messages.map((m) => m.at), [5, 10, 20, 30, 40, 50, 60])
  assert.deepEqual(by.user.messages.map((m) => m.at), [5, 10, 60])
  assert.deepEqual(by.team.messages.map((m) => m.at), [5, 20])
  assert.deepEqual(by[pairKey('Atlas', 'Lead')].messages.map((m) => m.at), [30, 40])
  // Roster order, not the alphabet: the coordinator comes first.
  assert.equal(by[pairKey('Atlas', 'Lead')].title, 'Lead ↔ Atlas')
  assert.equal(by[pairKey('Atlas', 'Lead')].last?.at, 40)
})

test('the composer of a thread addresses the people in it', () => {
  const groups = chatGroups(swarm, [msg('Lead', 'Atlas', 1)])
  const by = Object.fromEntries(groups.map((g) => [g.key, g]))
  assert.deepEqual(composerTargets(swarm, by.team), { targets: ['all'], initial: 'all' })
  assert.deepEqual(composerTargets(swarm, by[pairKey('Lead', 'Atlas')]), { targets: ['Lead', 'Atlas'], initial: 'Lead' })
  assert.equal(composerTargets(swarm, by.user).initial, 'Lead')
  assert.equal(composerTargets(swarm, by.all).initial, 'all')
})

test('every member gets its own colour, picked by role', () => {
  const colors = memberColors({
    members: [
      { name: 'Lead', role: 'coordinator' }, { name: 'Atlas', role: 'builder' }, { name: 'Forge', role: 'builder' },
      { name: 'Pixel', role: 'frontend' }, { name: 'Scout', role: 'scout' }, { name: 'Nova', role: 'reviewer' },
      { name: 'B3', role: 'builder' }, { name: 'B4', role: 'builder' }, { name: 'B5', role: 'builder' }
    ]
  } as Swarm)
  assert.equal(new Set(colors.values()).size, 9)
  assert.equal(colors.get('Lead'), '#e2b864')
  assert.equal(colors.get('Atlas'), '#7cc49b')
  assert.notEqual(colors.get('Forge'), colors.get('Atlas'))
  assert.equal(colors.get('Nova'), '#ab9ce2')
})

test('a broadcast counts every outcome, even when its sender has an early answer', () => {
  const at = 10
  const answered = { state: 'answered' as const, at }
  assert.equal(deliverySummary([answered, { state: 'working', at }, { state: 'silent', at }]), '1 answered, 1 working, 1 needs a check')
  assert.equal(deliverySummary([answered, { state: 'queued', at }, { state: 'dropped', at }]), '1 answered, 1 queued, 1 dismissed')
  assert.equal(deliverySummary([answered, answered, { state: 'sent', at, gist: true }]), '2 answered, 1 sent · Summary only for 1')
  assert.equal(deliverySummary([{ state: 'unknown', at }, { state: 'interrupted', at }, { state: 'unsent', at }]), '3 need a check')
  assert.equal(deliveryLabel({ state: 'sent', at, gist: true }), 'Sent · Summary only')
  assert.equal(deliveryLabel({ state: 'read', at }), 'Read')
  assert.equal(deliveryLabel({ state: 'ended', at }), 'Ended without a reply')
})
