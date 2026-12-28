/**
 * What is known about one swarm message in one recipient's terminal. The hub (src/main/features/swarm.ts) writes these
 * records, the chat, the task monitor and the recovery panel only read them. A state is never inferred from silence:
 * each one needs the evidence named here.
 */

import type { SwarmMessage, SwarmMessageStatus } from './swarm'

export type SwarmDeliveryState =
  /** Only in the app. Nothing was typed, so it can be typed later without a risk of repeating it. */
  | 'queued'
  /** Saved before the terminal was touched; the terminal has not said yet whether the Enter went out. */
  | 'sending'
  /** The Enter went out in the recipient's process. Says nothing about an answer. */
  | 'sent'
  /** The recipient showed activity of its own after that Enter. */
  | 'working'
  /** A reply that belongs to this delivery: send_message to the sender, or the answer of that very turn. */
  | 'answered'
  /** Its turn finished without a reply, or none was expected (cc, built-in commands, reports to the Lead). */
  | 'ended'
  /** The recipient fetched it with read_messages. */
  | 'read'
  /** Typed, but the Enter did not go out. The text may still be in the input. */
  | 'unsent'
  /** The app closed or the process changed after typing began and before anything was known. */
  | 'unknown'
  /** The Enter went out and then nothing: no activity, no new answer. */
  | 'silent'
  /** Received, then the app closed or the CLI ended before a reply. */
  | 'interrupted'
  /** Never sent and never will be: the swarm stopped, or the user dismissed it. */
  | 'dropped'

export interface SwarmDelivery {
  state: SwarmDeliveryState
  /** When this state began. */
  at: number
  /** Times it was typed into a terminal. More than one only after the user asked for it. */
  attempts?: number
  /** One sentence for the user: what was observed and where to look. */
  reason?: string
  /** Start time of the process it was typed into; evidence from another process does not count. */
  process?: number
  /** Only its summary line was typed; the full text waits in read_messages. */
  gist?: true
  /** Lead only: when that line reached the conversation. */
  shown?: number
  /** Lead only: when its full text last reached the conversation, typed or as a tool result. The state above is about the terminal. */
  read?: number
  /**
   * The first line that was typed. It holds a number or a time no other prompt in this terminal has, so the CLI's own
   * transcript can prove afterwards that this very prompt arrived. Absent for native commands, which cannot be told apart.
   */
  mark?: string
}

/** Someone has to look at the terminal. The app never types such a message again by itself. */
const CHECK: SwarmDeliveryState[] = ['unsent', 'unknown', 'silent', 'interrupted']
/** Nothing more is expected to happen, so history may drop the message. */
const SETTLED: SwarmDeliveryState[] = ['answered', 'ended', 'read', 'dropped']

export const needsCheck = (d: SwarmDelivery | undefined): boolean => !!d && CHECK.includes(d.state)
export const isSettled = (d: SwarmDelivery): boolean => SETTLED.includes(d.state)

/** The recipients of a message that someone has to look at. */
export const checksOf = (m: SwarmMessage): string[] => Object.entries(m.deliveries ?? {}).filter(([, d]) => needsCheck(d)).map(([id]) => id)

/** Every recipient is done with it. Saves from before `deliveries` fall back to what they recorded. */
export function messageSettled(m: SwarmMessage): boolean {
  if (m.to === 'user') return true
  const all = Object.values(m.deliveries ?? {})
  return all.length ? all.every(isSettled) : m.delivered
}

/**
 * One word for the whole message, always the least advanced recipient: one answer never speaks for a team.
 * A recipient that needs a look comes first, whatever the others did. One that never got it ('dropped') keeps the
 * message from counting as answered by all.
 */
export function messageStatus(m: SwarmMessage): SwarmMessageStatus {
  const states = Object.values(m.deliveries ?? {}).map((d) => d.state)
  if (!states.length) return m.status ?? (m.delivered ? 'delivered' : 'queued')
  if (states.every((s) => s === 'dropped')) return 'dropped'
  if (states.some((s) => CHECK.includes(s))) return 'unconfirmed'
  if (states.some((s) => s === 'queued' || s === 'sending')) return 'queued'
  if (states.every((s) => s === 'answered')) return 'answered'
  if (states.some((s) => s === 'working')) return 'processing'
  return 'delivered'
}
