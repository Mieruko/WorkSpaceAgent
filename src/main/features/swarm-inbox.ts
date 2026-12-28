import { randomUUID } from 'node:crypto'
import type { SwarmMessage, SwarmTask } from '../../shared/features/swarm'
import { askKind } from './swarm-gate'
import { afterMark, squash } from './swarm-mark'

/**
 * What a member reads in its next turn when many messages wait. Every turn re-reads the member's whole conversation, so
 * the cost of a backlog is the number of turns and the text typed into them. One envelope therefore takes as many
 * messages as fit: the user first, then what needs an answer, and long reports as one line that names the original.
 */

/** Size of one envelope. About what ten long messages took before; it bounds the prompt whatever the backlog. */
export const ENVELOPE_CHARS = 16_000
/** At most this much of it goes to summary lines, so messages that need an answer keep room for their full text. */
const GIST_CHARS = 8_000
const GIST_LINE = 200
/** The end of a question, blocker or review next to its first line: the condition that matters often stands there. */
const GIST_END = 160
/** So many waiting messages go out in every envelope whatever their rank, so none waits forever behind urgent ones. */
const AGED = 12
/** Before them, the first that need an answer: old notes must not take the place of the only open question. */
const URGENT = 4
/** Room for both, also after a long text by the user. */
const RESERVED_CHARS = 5_500
/** A summary of something this short saves nothing. */
const SHORT = 300
/** The user's own words are never summarized. Several long ones still end somewhere. */
const USER_CHARS = 45_000

/** Messages that may wait for one recipient, and how many of them one member may have sent. */
export const WAITING_LIMIT = 1_000
export const SENDER_LIMIT = 250
/** The user can still write when the team has filled the queue. */
const USER_RESERVE = 100

/** One waiting message as the hub hands it over. `text` is what the recipient should read (commands are rewritten). */
export interface InboxItem {
  message: SwarmMessage
  /** Role of the sender, when it is a member. */
  role?: string
  text: string
}

export interface Envelope {
  /** The prompt to type. */
  text: string
  /** Messages in it with their whole text, and those of which only the summary line is in it. */
  full: string[]
  gist: string[]
  /** Messages that stay queued for a later turn. */
  left: number
  /** The first line. Its last word is new for every envelope, also when the same messages are sent again. */
  mark: string
}

const KINDS = ['BLOCKED', 'QUESTION', 'ASSIGN', 'DECISION', 'REVIEW', 'DONE'] as const
export type MessageKind = (typeof KINDS)[number] | 'TASK' | 'OTHER'

export function messageKind(m: SwarmMessage): MessageKind {
  if (m.task) return 'TASK'
  const word = /^\s*([A-Za-z]+)\b/.exec(m.text)?.[1].toUpperCase()
  return KINDS.find((k) => k === word) ?? 'OTHER'
}

/** Lower goes first. Assignments and decisions are the Lead's to a worker; a worker's report can wait for them. */
function rank({ message: m }: InboxItem): number {
  if (m.from === 'user') return 0
  if (m.quiet) return 4
  const kind = messageKind(m)
  return kind === 'REVIEW' ? 2 : kind === 'DONE' || kind === 'OTHER' ? 3 : 1
}

const order = (m: SwarmMessage): number => m.seq ?? m.at

/** By rank; within a rank the senders take turns, each in the order it wrote. A flood by one never hides the others. */
export function inboxOrder(items: InboxItem[]): InboxItem[] {
  const ranks: Array<Map<string, InboxItem[]>> = []
  for (const item of [...items].sort((a, b) => order(a.message) - order(b.message))) {
    const senders = (ranks[rank(item)] ??= new Map())
    const from = item.message.from
    if (!senders.has(from)) senders.set(from, [])
    senders.get(from)!.push(item)
  }
  const out: InboxItem[] = []
  for (const senders of ranks) {
    if (!senders) continue
    const lists = [...senders.values()]
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i])
  }
  return out
}

/**
 * The messages that go out now because of their age: the oldest of every sender, then the oldest of all. Without them,
 * four busy members with questions would hold back a reviewer's only report for as long as they keep asking.
 */
function aged(items: InboxItem[]): InboxItem[] {
  const byAge = items.filter((i) => i.message.from !== 'user').sort((a, b) => order(a.message) - order(b.message))
  const senders = new Set<string>()
  const first = byAge.filter((i) => !senders.has(i.message.from) && senders.add(i.message.from))
  return [...new Set([...first, ...byAge])].slice(0, AGED)
}

/** Urgent messages overtake older ones of the same sender. The reader has to know before it takes the newest for the whole story. */
function overtaken(items: InboxItem[], shown: InboxItem[]): string {
  const picked = new Set(shown)
  const newest = new Map<string, number>()
  for (const i of shown) newest.set(i.message.from, Math.max(newest.get(i.message.from) ?? 0, order(i.message)))
  const older = new Map<string, number>()
  for (const i of items) {
    const from = i.message.from
    if (!picked.has(i) && order(i.message) < (newest.get(from) ?? 0)) older.set(from, (older.get(from) ?? 0) + 1)
  }
  return older.size ? ` Among them are older ones than you read here, from ${[...older].map(([from, n]) => `${from} (${n})`).join(', ')}.` : ''
}

/** How the first line starts when the envelope holds one message, which then has no line of its own. */
const LONE = '[Swarm message '
const SUMMARIES = 'Summaries only. Before you decide on one, open it with read_messages (ids: [numbers]):'
const ORDER_NOTE = 'The user and open questions come first. Each message stands on its own; only a report on the same task with a higher v replaces an earlier one.'
const SITUATION = 'Tasks waiting for your decision now:'
/** Stands between a briefing and the messages typed with it. */
const BRIEFED = '=== End of the briefing. This is new: ==='
const FOOTER = '(Reply with the send_message tool only if this asks you something or gives you work; plain terminal text does not reach the swarm board. No acknowledgements or thanks. Before reporting done, save findings with task_note / memory_write. Team: list_team.)'
const number = (m: SwarmMessage): string => (m.seq ? `#${m.seq} ` : '')
const sender = ({ message: m, role }: InboxItem): string => m.from === 'user' ? 'the user' : `${m.from}${role ? ` (${role})` : ''}`
const CC = ' [cc: for your information, do not reply]'
const label = (i: InboxItem): string => `${sender(i)}${i.message.quiet ? CC : ''}`

/** A message that is a single short line anyway is written as one, in full. */
const oneLine = (text: string): boolean => text.length <= GIST_LINE && !text.includes('\n')
const block = (i: InboxItem): string => oneLine(i.text)
  ? `${number(i.message)}From ${label(i)}: ${i.text}`
  : `${number(i.message)}From ${label(i)}:\n${i.text}`

const clip = (line: string, max: number): string => line.length > max ? `${line.slice(0, max - 1)}…` : line

function gistLine(i: InboxItem, ending = !!askKind(i.text)): string {
  const lines = i.text.split('\n').map((l) => l.trim()).filter(Boolean)
  const end = ending && lines.length > 1 ? ` … ${clip(lines[lines.length - 1], GIST_END)}` : ''
  return `${number(i.message)}From ${label(i)}: ${clip(lines[0] ?? '', GIST_LINE)}${end} [${i.text.length} characters]`
}

/**
 * The next envelope. Messages that do not fit stay in the queue in the same order; nothing is dropped here and a summary
 * line says so, with the number read_messages takes. `situation` is a line about the present state (see leadSituation).
 */
export function planEnvelope(items: InboxItem[], situation?: string, budget = ENVELOPE_CHARS): Envelope {
  const ref = randomUUID().slice(0, 6)
  if (items.length === 1) {
    const [only] = items
    const head = `${LONE}${number(only.message)}from ${label(only)} to you · ${ref}]`
    const text = `${head}\n${only.text}\n${situation ? `${situation}\n` : ''}${FOOTER}`
    return { text, full: [only.message.id], gist: [], left: 0, mark: head }
  }
  const blocks = new Map<InboxItem, string>()
  const gists = new Map<InboxItem, string>()
  let used = 0
  let summary = 0
  // First a place for as many as possible, then the full text for the most urgent of those that only got a line.
  const ranked = inboxOrder(items)
  for (const i of ranked.filter((r) => r.message.from === 'user')) {
    const text = block(i)
    if (blocks.size && used + text.length > USER_CHARS) break
    blocks.set(i, text)
    used += text.length + 2
  }
  // A long text by the user does not cost the team its turn.
  const room = Math.max(budget, used + RESERVED_CHARS)
  const team = ranked.filter((r) => r.message.from !== 'user')
  for (const i of new Set([...team.filter((r) => rank(r) === 1).slice(0, URGENT), ...aged(items), ...team])) {
    const short = i.text.length <= SHORT
    const text = short ? block(i) : gistLine(i)
    // Something always goes out, or the queue would never move.
    if (blocks.size + gists.size && (used + text.length > room || (!short && summary + text.length > GIST_CHARS))) break
    ;(short ? blocks : gists).set(i, text)
    used += text.length + (short ? 2 : 1)
    if (!short) summary += text.length + 1
  }
  for (const i of inboxOrder([...gists.keys()])) {
    const line = gists.get(i)!
    const text = block(i)
    if (used - line.length + text.length + 1 > budget) continue
    used += text.length + 1 - line.length
    gists.delete(i)
    blocks.set(i, text)
  }
  const chosen = inboxOrder([...blocks.keys()])
  const lines = inboxOrder([...gists.keys()])
  const count = chosen.length + lines.length
  const left = items.length - count
  const parts = [chosen.map((i) => blocks.get(i)).join('\n\n')]
  if (lines.length) parts.push(`${SUMMARIES}\n${lines.map((i) => gists.get(i)).join('\n')}`)
  const notes = [
    count > 2 && ORDER_NOTE,
    left > 0 && `${left} more wait for your next turn.${overtaken(items, [...chosen, ...lines])}`,
    situation
  ].filter(Boolean)
  if (notes.length) parts.push(notes.join('\n'))
  const seqs = [...chosen, ...lines].flatMap((i) => i.message.seq ?? [])
  const head = `[${count} swarm messages to you${seqs.length === count ? `, #${Math.min(...seqs)} to #${Math.max(...seqs)}` : ''} · ${ref}]`
  return {
    text: `${head}\n${parts.filter(Boolean).join('\n\n')}\n${FOOTER}`,
    full: chosen.map((i) => i.message.id), gist: lines.map((i) => i.message.id), left, mark: head
  }
}

/** A member's first message comes with its briefing. The mark stays in front, where a transcript excerpt keeps it. */
export const withBriefing = (envelope: Envelope, briefing: string): string =>
  `${envelope.mark}\n${briefing}\n${BRIEFED}${envelope.text.slice(envelope.mark.length)}`

const PARTS = [SUMMARIES, ORDER_NOTE, SITUATION, FOOTER.slice(0, 40)].map(squash)
/** What the envelope puts behind a message. Anything else there was added to the message in the terminal. */
const ends = (rest: string): boolean => !rest || /^(?:(?:#\d+)?From|\d+morewaitforyournextturn)/.test(rest) || PARTS.some((part) => rest.startsWith(part))

/**
 * Which of `items` are still in the prompt a transcript recorded, each as it was typed and in its own place. Undefined
 * when the prompt is not this envelope. One that was changed or removed before Enter had no part in that turn.
 */
export function typedItems(prompt: string, mark: string, items: Array<InboxItem & { gist?: boolean }>): boolean[] | undefined {
  const typed = afterMark(prompt, mark)
  if (typed === undefined) return undefined
  const briefed = typed.indexOf(squash(BRIEFED))
  const body = briefed < 0 ? typed : typed.slice(briefed + squash(BRIEFED).length)
  if (mark.startsWith(LONE)) return items.map((i) => body.startsWith(squash(i.text)) && ends(body.slice(squash(i.text).length)))
  return items.map((i) => {
    // A summary typed before an update of the app has no ending.
    for (const text of (i.gist ? [gistLine(i), gistLine(i, false)] : [block(i)]).map(squash)) {
      for (let at = body.indexOf(text); at >= 0; at = body.indexOf(text, at + 1)) if (ends(body.slice(at + text.length))) return true
    }
    return false
  })
}

/** The tasks that wait for the Lead right now. Read when the envelope is typed, so no lost or old report can hide one. */
export function leadSituation(tasks: SwarmTask[]): string | undefined {
  const open = tasks.filter((t) => t.execution !== 'lead' && (t.status === 'awaiting_lead' || t.status === 'failed'))
  if (!open.length) return undefined
  const shown = open.slice(0, 12).map((t) => `${t.id} ${t.status} v${t.version ?? 0}`)
  return `${SITUATION} ${shown.join(', ')}${open.length > shown.length ? ` and ${open.length - shown.length} more (task_status)` : ''}.`
}

/**
 * Why a new message cannot be accepted, or undefined. `waiting` are the messages still queued for that recipient. Asked
 * before anything is queued, so a refusal is the sender's to handle and an accepted message is never dropped later.
 */
export function refuseMessage(waiting: SwarmMessage[], from: string, to: string): string | undefined {
  if (from === 'user') {
    return waiting.length < WAITING_LIMIT + USER_RESERVE ? undefined
      : `Not sent: ${waiting.length} messages already wait for ${to}. Open its terminal and see why it does not take them.`
  }
  const mine = waiting.filter((m) => m.from === from).length
  if (mine >= SENDER_LIMIT) return `Not sent: ${mine} of your messages still wait for ${to}. Put what is left in one message, or in a file with its path.`
  if (waiting.length >= WAITING_LIMIT) return `Not sent: ${waiting.length} messages already wait for ${to}. Try again after its next turn.`
  return undefined
}
