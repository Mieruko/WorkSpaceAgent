import { SWARM_OUTCOMES, type Swarm, type SwarmMessage, type SwarmResolution, type SwarmTask } from '../../shared/features/swarm'
import type { SwarmDeliveryState } from '../../shared/features/swarm-delivery'

/**
 * What the Lead must know before a decision that cannot be taken back. In a busy team most reports reach it as one line,
 * and the condition that forbids an acceptance can be the last line of the original. So the acceptance itself asks: were
 * the questions, blockers and reviews about this task read in full, and did the Lead say how each one ended?
 *
 * Three things that are easily taken for one another are kept apart: a summary arrived (`gist`), the full text arrived,
 * and the matter is settled (`resolved`). Only the Lead's own words settle anything.
 */

export type AskKind = 'BLOCKED' | 'REVIEW' | 'QUESTION'

// The first word counts however it is written and whatever sign, number or emoji stands before it. Further down a line has
// to begin with the word in capitals: "DONE: …" can end with "BLOCKED: do not merge yet".
const FIRST = /^[^\p{L}]*(BLOCKED|REVIEW|QUESTION)(?![\p{L}\p{N}_])/iu
const LATER = /^[^\p{L}\n]*(BLOCKED|REVIEW|QUESTION)(?![./-]?[\p{L}\p{N}_])/gmu
/** The most serious first. */
const KINDS: AskKind[] = ['BLOCKED', 'REVIEW', 'QUESTION']

/** Whether a message to the Lead asks for a decision, and which one. A question that is also a blocker is a blocker. */
export function askKind(text: string): AskKind | undefined {
  const found = new Set([FIRST.exec(text), ...text.matchAll(LATER)].map((m) => m?.[1].toUpperCase()))
  return KINDS.find((kind) => found.has(kind))
}

/** The tasks a text names, by id or by its whole title. Short titles could be ordinary words. */
export function namedTasks(text: string, tasks: SwarmTask[]): string[] {
  const lower = text.toLowerCase()
  const ids = new Set(lower.match(/\bt[0-9a-f]{8}\b/g))
  return tasks.filter((t) => ids.has(t.id) || (t.title.trim().length >= 12 && lower.includes(t.title.trim().toLowerCase()))).map((t) => t.id)
}

/** The Lead's terminal, and since when its conversation goes on without a loss: a compaction or a fresh session forgets. */
export interface LeadContext {
  pane: string
  since: number
}

/**
 * What a decision of the Lead rests on. Snapshots, checks and a merge can take minutes, and the Lead goes on meanwhile:
 * what it reads or settles then is dealt with, but was not weighed. So only the state at the start counts.
 */
export interface DecisionStart {
  conversation: string
  since: number
  /** The last message there was. */
  seq: number
  /** Earlier ones that the Lead had yet to read or to settle. */
  owed: Set<number>
}

/** Whether the decision was made without this message, whatever became of it since. */
export const unweighed = (seq: number, began: Pick<DecisionStart, 'seq' | 'owed'>): boolean => seq > began.seq || began.owed.has(seq)

/** The prompt or the tool result that carried the message was taken in. */
const REACHED: SwarmDeliveryState[] = ['sent', 'working', 'answered', 'ended', 'read', 'interrupted']
export const hasReached = (state: SwarmDeliveryState): boolean => REACHED.includes(state)
export type Seen = 'no' | 'summary' | 'forgotten' | 'full'

/** When the Lead last got the full text. 0: at some time, which is good enough as long as it never forgot anything. */
export function readAt(m: SwarmMessage, pane: string): number | undefined {
  return m.deliveries?.[pane]?.read
}

export function seenBy(m: SwarmMessage, lead: LeadContext): Seen {
  const at = readAt(m, lead.pane)
  if (at !== undefined) return at < lead.since ? 'forgotten' : 'full'
  const d = m.deliveries?.[lead.pane]
  return d?.gist && hasReached(d.state) ? 'summary' : 'no'
}

export interface OpenMessage {
  message: SwarmMessage
  seen: Seen
  /** The Lead has to say how it ended. Otherwise its full text is all that is missing. */
  kind?: AskKind
  /** Nobody said which task it is about. */
  unsorted?: boolean
  /** The decision was made without it: it came later, or the Lead dealt with it only since. */
  late?: 'came' | 'dealt'
}

export type GateScope =
  /** Accepting this task, or recording it as integrated. */
  | { task: string }
  /** Calling these criteria verified. `complete` closes the whole mission. */
  | { criteria: string[]; complete: boolean }

/** Whether a report about a task came after its last acceptance. That one was made with all earlier reports read. */
export const sinceAcceptance = (seq: number, t: SwarmTask | undefined): boolean => !!t && seq > (t.acceptedThrough ?? 0)

/** The app's own reports name a task version that decide_task compares anyway. */
const APP = 'Tasks'

/**
 * A long chain of replies turns even a blocker into a cc. It still counts; a cc that its sender wanted names no task.
 * Messages from before `about` existed hold nothing, and what the user dismissed nothing but the asks in it.
 */
const counts = (m: SwarmMessage, lead: LeadContext): boolean => {
  const d = m.deliveries?.[lead.pane]
  if (!d || m.from === APP || !m.about && (m.quiet || m.from !== 'user')) return false
  return d.state !== 'dropped' || m.from !== 'user' && !!askKind(m.text)
}

/** Whether the Lead has yet to read this message or, if it asks for something, to say how that ended. */
export function owes(m: SwarmMessage, lead: LeadContext): boolean {
  if (!counts(m, lead)) return false
  // "Stop, do not merge" can wait in the queue while the Lead works on the acceptance.
  if (m.from === 'user') return seenBy(m, lead) === 'no'
  return askKind(m.text) ? !m.resolved : seenBy(m, lead) !== 'full'
}

/** The messages that stand in the way, the most serious first. With `began`, also those the decision was made without. */
export function openMessages(messages: SwarmMessage[], tasks: SwarmTask[], lead: LeadContext, scope: GateScope, began?: Pick<DecisionStart, 'seq' | 'owed'>): OpenMessage[] {
  const status = new Map(tasks.map((t) => [t.id, t.status]))
  const task = 'task' in scope ? tasks.find((t) => t.id === scope.task) : undefined
  const concerns = (m: SwarmMessage): boolean => {
    const about = m.about!
    if ('task' in scope) return about.includes(scope.task)
    if (scope.criteria.some((id) => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(m.text))) return true
    // Open work holds its own acceptance. Calling the mission complete needs an answer to everything that was not given up.
    return about.some((id) => scope.complete ? status.get(id) !== 'cancelled' : status.get(id) === 'done')
  }
  const open: OpenMessage[] = []
  for (const message of messages) {
    const owed = owes(message, lead)
    if (!owed && !(began && unweighed(message.seq!, began) && counts(message, lead))) continue
    const ask = message.from === 'user' ? undefined : askKind(message.text)
    const unsorted = !!ask && !message.about!.length
    if (message.from !== 'user' && !unsorted && !(concerns(message) && (ask || sinceAcceptance(message.seq!, task)))) continue
    const late = began && message.seq! > began.seq ? 'came' : owed ? undefined : 'dealt'
    open.push({ message, seen: seenBy(message, lead), ...(ask && owed ? { kind: ask } : {}), ...(unsorted ? { unsorted } : {}), ...(late ? { late } : {}) })
  }
  const rank = (o: OpenMessage): number => o.message.from === 'user' ? 0 : o.kind ? 1 + KINDS.indexOf(o.kind) : 4
  return open.sort((a, b) => rank(a) - rank(b) || a.message.seq! - b.message.seq!)
}

/**
 * What a CLI hands to its model in one piece. Beyond that it cuts out the middle: Claude Code from an error above 10,000
 * characters, Codex from any answer above 10,000 tokens, which it counts as four bytes each. A text that was cut would
 * count as read without having arrived.
 */
export const REFUSAL_CHARS = 9_500
export const ANSWER_BYTES = 32_000
/** Of a refusal: the numbers it lists and what to do about them. */
const FRAME_CHARS = 1_800
/** Of a longer answer: which part it is, or the numbers it leaves out. */
export const FRAME_BYTES = 1_000

/** Where the part of a text ends that begins at `from` and fits into one answer. */
export function partEnd(text: string, from: number, max = ANSWER_BYTES - FRAME_BYTES): number {
  let end = Math.min(text.length, from + max)
  for (let size; (size = Buffer.byteLength(text.slice(from, end))) > max;) end = from + Math.floor((end - from) * max / size)
  // Not between the halves of an emoji.
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end
}

export const numbers = (all: number[], max = 100): string => all.slice(0, max).join(', ') + (all.length > max ? ` and ${all.length - max} more` : '')
const seqs = (list: OpenMessage[]): number[] => list.map((o) => o.message.seq!)

export interface GateReport {
  text: string
  /** Messages whose full text is in it: the caller records that the Lead has them now. */
  shown: SwarmMessage[]
}

/**
 * Why the decision waits, with the texts the Lead lacks as far as there is room for them whole. A text it already has in its
 * conversation is only named.
 */
export function gateReport(open: OpenMessage[], what: string, swarm: Swarm, tasks: SwarmTask[], room = REFUSAL_CHARS): GateReport {
  const blocks: Array<{ o: OpenMessage; block: string }> = []
  const left: OpenMessage[] = []
  let used = 0
  for (const o of open) {
    const m = o.message
    const notes = [
      o.kind ? 'settle it' : o.seen === 'full' ? 'weigh it' : 'read it',
      o.late && (o.late === 'came' ? 'it came after you decided' : 'you dealt with it only after you decided'),
      m.about?.length ? `about ${m.about.join(', ')}` : o.unsorted && 'about an unknown task',
      ...Object.entries(m.aboutVersions ?? {}).map(([id, then]) => `${id} was at v${then.version}${then.revision ? ` of ${then.revision.slice(0, 12)}` : ''}, now v${tasks.find((t) => t.id === id)?.version ?? 0}`),
      m.from !== 'user' && !swarm.members.some((x) => x.name === m.from) && 'its sender left'
    ].filter(Boolean).join('; ')
    const head = `#${m.seq} From ${m.from === 'user' ? 'the user' : m.from} (${notes})`
    const block = o.seen === 'full' ? `${head}: ${clip(firstLine(m.text), 160)} [you have the full text]` : `${head}:\n${m.text}`
    if (used + block.length > room - FRAME_CHARS) {
      left.push(o)
      continue
    }
    blocks.push({ o, block })
    used += block.length + 2
  }
  const settle = open.filter((o) => o.kind)
  const report = (): string => [
    `Not decided. ${open.length === 1 ? 'One message' : `${open.length} messages`} to you must be dealt with before ${what}.`,
    ...blocks.map((b) => b.block),
    left.length > 0 && `Not shown here for lack of room: ${numbers(seqs(left))}. Open them with read_messages (ids).`,
    [
      settle.length > 0 && `Act on what they ask, then record how each of ${numbers(seqs(settle))} ended with resolve_messages (ids, outcome, reason). Reading alone settles nothing.`,
      settle.some((o) => o.unsorted) && 'For one about other work, give resolve_messages its task instead.',
      'After that repeat the decision.'
    ].filter(Boolean).join(' ')
  ].filter(Boolean).join('\n\n')
  // The frame is an estimate. What counts as read depends on the text as it is sent.
  let text = report()
  while (text.length > room && blocks.length) {
    left.push(blocks.pop()!.o)
    text = report()
  }
  return { text, shown: blocks.filter((b) => b.o.seen !== 'full').map((b) => b.o.message) }
}

const firstLine = (text: string): string => text.split('\n').find((l) => l.trim())?.trim() ?? ''
const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text

export interface ResolveInput {
  ids: number[]
  outcome?: SwarmResolution['outcome']
  reason: string
  /** The tasks the messages turn out to be about. Without an outcome they stay open there. */
  tasks?: string[]
}

export interface ResolvePlan {
  /** Every message to change; the same words that a member sent again are one matter. */
  messages: SwarmMessage[]
  /** Already settled before. */
  done: number[]
}

/**
 * Checks what the Lead wants to record. Nothing is changed here: an error leaves every message as it was. A message can
 * only be settled, or moved to another task, by a Lead that has its full text. `later` is said after everything so far.
 */
export function planResolve(input: ResolveInput, messages: SwarmMessage[], tasks: SwarmTask[], lead: LeadContext, later = false): ResolvePlan {
  const { ids, outcome, reason } = input
  if (!Array.isArray(ids) || !ids.length || !ids.every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('ids must be a nonempty list of message numbers.')
  if (outcome === undefined ? !input.tasks?.length : !SWARM_OUTCOMES.includes(outcome)) throw new Error(`Give an outcome (${SWARM_OUTCOMES.join(', ')}), or the task the messages belong to.`)
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('Say in one sentence what was done or decided about it.')
  const unknown = input.tasks?.filter((id) => !tasks.some((t) => t.id === id))
  if (unknown?.length) throw new Error(`No such task: ${unknown.join(', ')}.`)
  const mine = messages.filter((m) => m.deliveries?.[lead.pane] && m.about && askKind(m.text))
  const missing = ids.filter((n) => !mine.some((m) => m.seq === n))
  if (missing.length) throw new Error(`Not an open question, blocker or review to you: ${missing.join(', ')}. Nothing was recorded.`)
  const named = mine.filter((m) => ids.includes(m.seq!))
  const unread = named.filter((m) => !m.resolved && seenBy(m, lead) !== 'full').map((m) => m.seq!)
  if (unread.length) throw new Error(`Not read in full yet: ${unread.join(', ')}. Open them with read_messages (ids) first. Nothing was recorded.`)
  const open = named.filter((m) => !m.resolved)
  // "BLOCKED: tests still fail" once more can mean that the repair did not help. So only copies that the Lead knows of go
  // along, but an answer that is still to be sent is one to every copy that exists now.
  const knows = (m: SwarmMessage): boolean => {
    const seen = seenBy(m, lead)
    return seen === 'full' || seen === 'summary' && (m.deliveries![lead.pane].shown ?? 0) >= lead.since
  }
  const copies = mine.filter((m) => !m.resolved && !open.includes(m) && (later || knows(m)) &&
    open.some((o) => o.from === m.from && o.text === m.text && sameTasks(o, m)))
  return { messages: [...open, ...copies], done: named.filter((m) => m.resolved).map((m) => m.seq!) }
}

/**
 * The questions that a message of the Lead answers, by the numbers it gives. Only the Lead can tell an answer from a
 * question in return, so a number in the text settles nothing.
 */
export function planAnswers(answers: unknown, messages: SwarmMessage[], tasks: SwarmTask[], lead: LeadContext): SwarmMessage[] {
  const plan = planResolve({ ids: answers as number[], outcome: 'answered', reason: 'Answered.' }, messages, tasks, lead, true).messages
  for (const m of plan) {
    const kind = askKind(m.text)
    if (kind !== 'QUESTION') throw new Error(`#${m.seq} is a ${kind}: an answer alone does not settle it. Deal with it, then use resolve_messages. Nothing was sent.`)
  }
  return plan
}

/** About the same tasks in the same state. "May I go on?" about a later version is another question. */
export function sameTasks(a: Pick<SwarmMessage, 'about' | 'aboutVersions'>, b: Pick<SwarmMessage, 'about' | 'aboutVersions'>): boolean {
  const at = (m: typeof a, id: string): string => `${m.aboutVersions?.[id]?.version} ${m.aboutVersions?.[id]?.revision}`
  return a.about!.length === b.about!.length && a.about!.every((id) => b.about!.includes(id) && at(a, id) === at(b, id))
}
