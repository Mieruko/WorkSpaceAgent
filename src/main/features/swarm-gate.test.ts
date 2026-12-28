import assert from 'node:assert/strict'
import { test } from 'node:test'
import { askKind, gateReport, hasReached, namedTasks, openMessages, owes, planResolve, seenBy, type GateScope } from './swarm-gate'
import type { Swarm, SwarmMessage, SwarmTask } from '../../shared/features/swarm'
import type { SwarmDelivery } from '../../shared/features/swarm-delivery'

const LEAD = { pane: 'lead', since: 0 }
const A = 'taaaaaaaa', B = 'tbbbbbbbb'
const task = (id: string, status: SwarmTask['status'] = 'awaiting_lead', title = 'Parser ' + id): SwarmTask =>
  ({ id, status, title, version: 7 }) as SwarmTask
const tasks = [task(A), task(B)]
const swarm = { id: 's', members: [{ name: 'Lead' }, { name: 'Forge' }, { name: 'Nova' }] } as Swarm
let seq = 0
const msg = (text: string, about: string[] | undefined = [A], delivery: Partial<SwarmDelivery> = {}, more: Partial<SwarmMessage> = {}): SwarmMessage => {
  const lead = { state: 'ended', at: 10, ...delivery } as SwarmDelivery
  if (hasReached(lead.state) && !lead.gist && !('read' in delivery)) lead.read = lead.at
  return { id: 'm' + ++seq, seq, swarmId: 's', from: 'Forge', to: 'Lead', text, at: seq, about, deliveries: { lead }, ...more } as SwarmMessage
}
const held = (messages: SwarmMessage[], scope: GateScope = { task: A }, list = tasks, lead = LEAD): number[] =>
  openMessages(messages, list, lead, scope).map(o => o.message.seq!)

test('the word that asks for a decision is found however it is dressed, and not in the middle of a sentence', () => {
  for (const [text, kind] of [
    ['BLOCKED: no access', 'BLOCKED'], ['**REVIEW**: must fix', 'REVIEW'], ['[question] which one?', 'QUESTION'], ['  Blocked by the lock', 'BLOCKED'],
    ['DONE: parser\nFiles: a.ts\nBLOCKED: do not merge before the key is rotated', 'BLOCKED'],
    ['DONE: parser\n- REVIEW: two findings', 'REVIEW'],
    ['DONE: nothing is blocked', undefined], ['DONE: x\nThe review: fine', undefined], ['Reviewed everything', undefined], ['', undefined]
  ] as const) assert.equal(askKind(text), kind, text)
})

test('a text names a task by its id or its whole title', () => {
  const list = [task(A, 'running', 'Durable stop'), task(B, 'running', 'UI')]
  assert.deepEqual(namedTasks(`see ${A.toUpperCase()}, not taaaaaaaab`, list), [A])
  assert.deepEqual(namedTasks('REVIEW: durable STOP still merges', list), [A])
  assert.deepEqual(namedTasks('The UI is fine', list), [])
})

test('a summary, a full text and a settled matter are three different things', () => {
  const states: Array<[Partial<SwarmDelivery>, string]> = [
    [{ state: 'queued' }, 'no'], [{ state: 'sending' }, 'no'], [{ state: 'unsent' }, 'no'], [{ state: 'unknown' }, 'no'], [{ state: 'dropped' }, 'no'],
    [{ state: 'ended', gist: true }, 'summary'], [{ state: 'ended' }, 'full'], [{ state: 'read' }, 'full'], [{ state: 'working', at: 5 }, 'full']
  ]
  for (const [delivery, seen] of states) assert.equal(seenBy(msg('REVIEW: x', [A], delivery), LEAD), seen, JSON.stringify(delivery))
  assert.equal(seenBy(msg('REVIEW: x', [A], { at: 5 }), { pane: 'lead', since: 6 }), 'forgotten')
  // Its turn can end after the CLI compacted by itself. What counts is when the text went in, by whatever way.
  assert.equal(seenBy(msg('REVIEW: x', [A], { at: 9, read: 5 }), { pane: 'lead', since: 6 }), 'forgotten')
  assert.equal(seenBy(msg('REVIEW: x', [A], { state: 'unknown', at: 5, read: 7 }), { pane: 'lead', since: 6 }), 'full')
  // That it arrived says nothing about when, and the time of the receipt is only when this was found out.
  assert.equal(seenBy(msg('REVIEW: x', [A], { at: 9, read: undefined }), { pane: 'lead', since: 6 }), 'no')
  assert.equal(seenBy(msg('REVIEW: x', [A], { at: 9, read: 0 }), { pane: 'lead', since: 6 }), 'forgotten')
  assert.equal(seenBy(msg('REVIEW: x', [A], { at: 9, read: 0 }), LEAD), 'full')
  const read = msg('REVIEW: must fix', [A], { state: 'read' })
  assert.deepEqual(held([read]), [read.seq], 'reading settles nothing')
  read.resolved = { by: 'Lead', at: 1, outcome: 'fixed', reason: 'done' }
  assert.deepEqual(held([read]), [])
})

test('only what concerns the decision holds it', () => {
  const mine = msg('BLOCKED: parser'), other = msg('BLOCKED: ui', [B]), both = msg('QUESTION: which first?', [A, B]), unsorted = msg('REVIEW: must fix', [])
  const cc = msg('BLOCKED: parser', undefined, {}, { quiet: true }), old = msg('BLOCKED: parser', undefined), app = msg('REVIEW: x', [A], {}, { from: 'Tasks' })
  old.about = cc.about = undefined
  const elsewhere = msg('BLOCKED: parser', [A], {}, { deliveries: { nova: { state: 'queued', at: 1 } } })
  const all = [mine, other, both, unsorted, cc, old, app, elsewhere]
  assert.deepEqual(held(all), [mine.seq, unsorted.seq, both.seq])
  assert.deepEqual(held(all, { task: B }), [other.seq, unsorted.seq, both.seq])
})

test('a report about the task that the Lead does not have in full, or no longer, holds its acceptance', () => {
  const queued = msg('DONE: one test is red', [A], { state: 'queued' }), gist = msg('DONE: x', [A], { gist: true })
  const full = msg('DONE: y'), foreign = msg('DONE: z', [B], { state: 'queued' }), forgotten = msg('DONE: w', [A], { at: 1 })
  assert.deepEqual(held([queued, gist, full, foreign, forgotten], { task: A }, tasks, { pane: 'lead', since: 5 }), [queued.seq, gist.seq, forgotten.seq])
})

test('the most serious word of a message decides what it is, wherever it stands', () => {
  for (const [text, kind] of [['QUESTION: a or b?\nBLOCKED: until then', 'BLOCKED'], ['DONE: x\n- **REVIEW**: look\nQUESTION: y?', 'REVIEW'], ['QUESTION: is this blocked: or not?', 'QUESTION'],
    ['DONE: nothing BLOCKED: here', undefined], ['blocked, no key', 'BLOCKED'], ['REVIEW: ok\nBLOCKED: no', 'BLOCKED']] as const) assert.equal(askKind(text), kind, text)
})

test('an unread message of the user holds every decision and comes first', () => {
  const blocked = msg('BLOCKED: x'), user = msg('Stop, do not merge', undefined, { state: 'queued' }, { from: 'user' })
  const seen = msg('Go on', undefined, { state: 'working' }, { from: 'user' })
  assert.deepEqual(held([blocked, user, seen]), [user.seq, blocked.seq])
  assert.deepEqual(held([user, seen], { criteria: ['c1'], complete: false }), [user.seq])
})

test('a verified criterion waits for finished work, unsorted messages and those that name it, not for running work', () => {
  const list = [task(A, 'done'), task(B, 'running')]
  const done = msg('REVIEW: still wrong'), running = msg('QUESTION: which?', [B]), named = msg('BLOCKED: stop-durable is not proven', [B]), unsorted = msg('QUESTION: which?', [])
  const all = [done, running, named, unsorted]
  assert.deepEqual(held(all, { criteria: ['stop-durable'], complete: false }, list), [named.seq, done.seq, unsorted.seq])
  assert.deepEqual(held(all, { criteria: ['stop'], complete: false }, list), [done.seq, unsorted.seq], 'part of a longer id is no match')
  assert.deepEqual(held(all, { criteria: [], complete: true }, list), [named.seq, done.seq, running.seq, unsorted.seq])
  assert.deepEqual(held([running], { criteria: [], complete: true }, [task(A, 'done'), task(B, 'cancelled')]), [])
})

test('a decision is held by what it was made without, also when the Lead has read and settled that since', () => {
  const settledOnce = { resolved: { outcome: 'fixed', reason: 'x', by: 'Lead', at: 9 } } as Partial<SwarmMessage>
  const known = [msg('DONE: parser'), msg('BLOCKED: known before', [A], {}, settledOnce)]
  const owed = [msg('DONE: read since'), msg('BLOCKED: settled since', [A], {}, settledOnce), msg('BLOCKED: about other work', [B], {}, settledOnce)]
  const began = { seq: owed[2].seq!, owed: new Set(owed.map(m => m.seq!)) }
  const settled = { resolved: { outcome: 'fixed', reason: 'x', by: 'Lead', at: 9 } } as Partial<SwarmMessage>
  const later = [msg('DONE: a correction'), msg('BLOCKED: old build', [A], {}, settled), msg('BLOCKED: of no known task', [], {}, settled), msg('not yet', undefined, {}, { from: 'user' })]
  const others = [msg('DONE: other work', [B]), msg('BLOCKED: other work', [B], {}, settled),
    msg('DONE: given up', [A], { state: 'dropped' }), msg('never mind', undefined, { state: 'dropped' }, { from: 'user' })]
  const all = [...known, ...owed, ...later, ...others]
  assert.deepEqual(held(all), [])
  const open = openMessages(all, tasks, LEAD, { task: A }, began)
  assert.deepEqual(open.map(o => o.message.seq), [later[3], owed[0], owed[1], later[0], later[1], later[2]].map(m => m.seq))
  // The answers are given. What is left is to weigh them and decide again.
  assert.ok(open.every(o => o.late && !o.kind))
  const { text, shown } = gateReport(open, 'the merge', swarm, tasks)
  assert.match(text, new RegExp(`#${owed[0].seq} .*weigh it; you dealt with it only after you decided`))
  assert.match(text, new RegExp(`#${later[0].seq} .*weigh it; it came after you decided`))
  assert.doesNotMatch(text, /settle it|resolve_messages/)
  assert.deepEqual(shown, [])
  assert.deepEqual(openMessages(all, tasks, LEAD, { task: A }, { seq: others.at(-1)!.seq!, owed: new Set() }), [])
})

test('what the Lead owes is what holds a decision, without regard to the task', () => {
  const at = (m: SwarmMessage): boolean => owes(m, LEAD)
  const user = { from: 'user' }, settled = { resolved: { outcome: 'fixed', reason: 'x', by: 'Lead', at: 9 } } as Partial<SwarmMessage>
  assert.ok([msg('DONE: x', [B], { read: undefined }), msg('BLOCKED: x', []), msg('BLOCKED: x', [A], { state: 'dropped' }), msg('stop', undefined, { read: undefined, state: 'queued' }, user)].every(at))
  assert.ok(![msg('DONE: x'), msg('BLOCKED: x', [A], {}, settled), msg('DONE: x', [A], { read: undefined, state: 'dropped' }), msg('stop', undefined, {}, user),
    msg('BLOCKED: x', [], {}, { about: undefined }), msg('hint', [], { read: undefined }, { ...user, about: undefined, quiet: true }), msg('Task result', [A], { read: undefined }, { from: 'Tasks' })].some(at))
})

test('the refusal carries the texts the Lead lacks in full, up to the last line', () => {
  const long = 'BLOCKED: storage\n' + 'detail '.repeat(250) + '\nCondition: do not accept before the key is rotated.'
  const lacking = msg(long, [A], { gist: true }, { aboutVersions: { [A]: { version: 3, revision: 'abcdef1234567890' } } })
  const known = msg('QUESTION: which port?\nlast line', [A]), gone = msg('REVIEW: x', [], { state: 'queued' }, { from: 'Echo' })
  const { text, shown } = gateReport(openMessages([lacking, known, gone], tasks, LEAD, { task: A }), 'accepting ' + A, swarm, tasks)
  assert.ok(text.includes(long))
  assert.deepEqual(shown, [lacking, gone])
  assert.match(text, /taaaaaaaa was at v3 of abcdef123456, now v7/)
  assert.match(text, /its sender left/)
  assert.match(text, /which port\? \[you have the full text\]/)
  assert.doesNotMatch(text, /last line/)
  assert.match(text, /about an unknown task/)
  assert.match(text, new RegExp(`each of ${lacking.seq}, ${gone.seq}, ${known.seq} ended with resolve_messages`))
})

test('a backlog is listed by number instead of filling the conversation, and nothing left out counts as read', () => {
  const many = Array.from({ length: 600 }, (_, i) => msg(`REVIEW: finding ${i}\n` + 'x'.repeat(1700) + '\nend ' + i, [A], { state: 'queued' }))
  const { text, shown } = gateReport(openMessages(many, tasks, LEAD, { task: A }), 'accepting ' + A, swarm, tasks)
  assert.ok(text.length < 10_000, String(text.length))
  assert.ok(shown.length >= 3)
  for (const m of many) assert.equal(text.includes(m.text), shown.includes(m))
  assert.match(text, new RegExp(`Not shown here for lack of room: ${many[shown.length].seq},`))
  assert.match(text, /and 49\d more/)
  // Six digits in both lists of numbers take more room than the estimate leaves for them.
  const late = Array.from({ length: 600 }, (_, i) => msg(`REVIEW: late ${i}.`, [A], { state: 'queued' }, { seq: 100_000 + i }))
  const full = gateReport(openMessages(late, tasks, LEAD, { task: A }), 'accepting ' + A, swarm, tasks)
  assert.ok(full.text.length <= 9_500, String(full.text.length))
  assert.ok(full.shown.length > 50)
  for (const m of late) assert.equal(full.text.includes(m.text), full.shown.includes(m))
  const huge = msg('REVIEW: ' + 'y'.repeat(15_000), [A], { state: 'queued' })
  const named = gateReport(openMessages([huge], tasks, LEAD, { task: A }), 'x', swarm, tasks)
  assert.deepEqual([named.shown, named.text.length < 1000], [[], true], 'a text that would be cut is only named')
  assert.match(named.text, new RegExp(`Not shown here for lack of room: ${huge.seq}\\. Open them with read_messages`))
})

test('only a text that was read in full can be settled or moved, and an error changes nothing', () => {
  const read = msg('REVIEW: must fix'), gist = msg('BLOCKED: x', [A], { gist: true }), queued = msg('QUESTION: y', [], { state: 'queued' })
  const report = msg('DONE: z'), cc = msg('BLOCKED: x', undefined, {}, { quiet: true })
  delete cc.about
  const all = [read, gist, queued, report, cc]
  const plan = (input: object, lead = LEAD) => planResolve({ outcome: 'fixed', reason: 'fixed in 1a2b', ...input } as never, all, tasks, lead)
  assert.deepEqual(plan({ ids: [read.seq] }), { messages: [read], done: [] })
  assert.throws(() => plan({ ids: [read.seq, gist.seq] }), new RegExp(`Not read in full yet: ${gist.seq}`))
  assert.throws(() => plan({ ids: [queued.seq], outcome: undefined, tasks: [B] }), /Not read in full/)
  assert.throws(() => plan({ ids: [read.seq] }, { pane: 'lead', since: 11 }), /Not read in full/)
  for (const m of [report, cc]) assert.throws(() => plan({ ids: [m.seq] }), /Not an open question/)
  assert.throws(() => plan({ ids: [99999] }), /99999/)
  assert.throws(() => plan({ ids: [] }), /nonempty/)
  assert.throws(() => plan({ ids: [read.seq], reason: ' ' }), /one sentence/)
  assert.throws(() => plan({ ids: [read.seq], outcome: 'ignored' }), /Give an outcome/)
  assert.throws(() => plan({ ids: [read.seq], outcome: undefined }), /Give an outcome/)
  assert.throws(() => plan({ ids: [read.seq], outcome: undefined, tasks: ['tcccccccc'] }), /No such task: tcccccccc/)
  assert.deepEqual(plan({ ids: [read.seq], outcome: undefined, tasks: [B] }).messages, [read])
})

test('the same words sent twice are one matter as far as the Lead knows; later, by another member or about another task they are not', () => {
  const first = msg('BLOCKED: no key'), again = msg('BLOCKED: no key', [A], { gist: true }), unseen = msg('BLOCKED: no key', [A], { state: 'queued' }), nova = msg('BLOCKED: no key', [A], {}, { from: 'Nova' })
  const other = msg('BLOCKED: no key', [B])
  const all = [first, again, unseen, nova, other]
  const plan = (later?: boolean) => planResolve({ ids: [first.seq!], outcome: 'fixed', reason: 'key added' }, all, tasks, LEAD, later).messages
  assert.deepEqual(plan(true), [first, again, unseen], 'an answer that is still to be sent comes after all of them')
  const messages = plan()
  assert.deepEqual(messages, [first, again])
  for (const m of messages) m.resolved = { by: 'Lead', at: 1, outcome: 'fixed', reason: 'key added' }
  const later = msg('BLOCKED: no key')
  assert.deepEqual(held([...all, later]), [unseen.seq, nova.seq, later.seq])
  assert.deepEqual(planResolve({ ids: [first.seq!], outcome: 'fixed', reason: 'x' }, all, tasks, LEAD), { messages: [], done: [first.seq] })
})
