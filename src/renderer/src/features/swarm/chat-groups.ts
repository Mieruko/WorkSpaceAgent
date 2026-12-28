import { needsCheck, type SwarmDelivery, type SwarmDeliveryState } from '@shared/features/swarm-delivery'
import type { Swarm, SwarmMessage } from '@shared/features/swarm'

/**
 * A swarm's conversation split the way a chat app lists it: everything, the user's own thread with the team,
 * broadcasts, and one thread per pair of members that talked to each other.
 */
export type ChatGroupKind = 'all' | 'user' | 'team' | 'pair'

export interface ChatGroup {
  /** 'all', 'user', 'team' or 'pair:<name>|<name>' (names sorted). */
  key: string
  kind: ChatGroupKind
  title: string
  /** Members in the thread (for a pair, both of them); empty for the threads that take everyone. */
  members: string[]
  messages: SwarmMessage[]
  last?: SwarmMessage
}

export const pairKey = (a: string, b: string): string => `pair:${[a, b].sort((x, y) => x.localeCompare(y)).join('|')}`

/** The threads a message belongs to besides 'all'. */
export function groupKeysOf(m: SwarmMessage): string[] {
  const keys: string[] = []
  if (m.from === 'user' || m.to === 'user') keys.push('user')
  if (m.to === 'all') keys.push('team')
  if (keys.length === 0) keys.push(pairKey(m.from, m.to))
  return keys
}

/** Fixed threads first, then pairs with the latest activity on top. Messages inside a thread are oldest first. */
export function chatGroups(swarm: Swarm, messages: SwarmMessage[]): ChatGroup[] {
  const sorted = [...messages].sort((a, b) => a.at - b.at)
  const groups = new Map<string, ChatGroup>([
    ['all', { key: 'all', kind: 'all', title: 'All activity', members: [], messages: sorted }],
    ['user', { key: 'user', kind: 'user', title: 'You', members: [], messages: [] }],
    ['team', { key: 'team', kind: 'team', title: 'Everyone', members: [], messages: [] }]
  ])
  for (const m of sorted) {
    for (const key of groupKeysOf(m)) {
      let g = groups.get(key)
      if (!g) {
        const members = key.slice('pair:'.length).split('|')
        g = { key, kind: 'pair', title: members.join(' ↔ '), members, messages: [] }
        groups.set(key, g)
      }
      g.messages.push(m)
    }
  }
  for (const g of groups.values()) g.last = g.messages[g.messages.length - 1]
  const fixed = ['all', 'user', 'team'].map((k) => groups.get(k)!)
  const pairs = [...groups.values()].filter((g) => g.kind === 'pair').sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0))
  // A pair's title follows the roster order (coordinator first) rather than the alphabet.
  const order = (name: string): number => {
    const i = swarm.members.findIndex((m) => m.name === name)
    return i < 0 ? Number.MAX_SAFE_INTEGER : i
  }
  for (const g of pairs) {
    g.members.sort((a, b) => order(a) - order(b))
    g.title = g.members.join(' ↔ ')
  }
  return [...fixed, ...pairs]
}

/** Whom the composer can address in a thread, and who is picked first. */
export function composerTargets(swarm: Swarm, group: ChatGroup): { targets: string[]; initial: string } {
  const names = swarm.members.map((m) => m.name)
  const coordinator = swarm.members.find((m) => m.role === 'coordinator')?.name
  if (group.kind === 'team') return { targets: ['all'], initial: 'all' }
  if (group.kind === 'pair') return { targets: group.members, initial: group.members[0] }
  if (group.kind === 'user') return { targets: ['all', ...names], initial: coordinator ?? 'all' }
  return { targets: ['all', ...names], initial: 'all' }
}

const LABELS: Record<SwarmDeliveryState, string> = {
  queued: 'Queued', sending: 'Sending', sent: 'Sent', working: 'Working', answered: 'Answered',
  ended: 'Ended without a reply', read: 'Read', unsent: 'Not sent', unknown: 'Delivery unknown',
  silent: 'No activity after send', interrupted: 'Interrupted', dropped: 'Dismissed'
}

export function deliveryLabel(d: SwarmDelivery): string {
  return LABELS[d.state] + (d.gist ? ' · Summary only' : '')
}

/** Count every recipient, including a dismissed delivery, even when the legacy status says answered. */
export function deliverySummary(deliveries: SwarmDelivery[]): string {
  const counts = new Map<string, number>()
  let checks = 0
  let summaries = 0
  for (const d of deliveries) {
    if (d.gist) summaries++
    if (needsCheck(d)) { checks++; continue }
    const label = LABELS[d.state].toLowerCase()
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const parts = [...counts].map(([label, n]) => n + ' ' + label)
  if (checks) parts.push(checks + (checks === 1 ? ' needs a check' : ' need a check'))
  return parts.join(', ') + (summaries ? ' · Summary only for ' + summaries : '')
}
