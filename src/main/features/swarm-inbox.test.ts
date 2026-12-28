import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ENVELOPE_CHARS, SENDER_LIMIT, WAITING_LIMIT, inboxOrder, leadSituation, planEnvelope, refuseMessage, type InboxItem } from './swarm-inbox'
import type { SwarmMessage, SwarmTask } from '../../shared/features/swarm'

let next = 0
const msg = (from: string, text: string, extra: Partial<SwarmMessage> = {}): InboxItem => {
  const seq = ++next
  return { text, ...(from === 'user' ? {} : { role: 'builder' }),
    message: { id: `m${seq}`, swarmId: 's', from, to: 'Lead', text, at: 1000 + seq, seq, delivered: false, ...extra } }
}
const froms = (items: InboxItem[]): string[] => items.map((i) => i.message.from)

/** Runs the queue dry the way the hub does and returns every envelope. */
function drain(items: InboxItem[]): Array<ReturnType<typeof planEnvelope>> {
  const out = []
  let queue = items
  while (queue.length) {
    const e = planEnvelope(queue)
    assert.ok(e.full.length + e.gist.length > 0, 'an envelope always moves the queue')
    const gone = new Set([...e.full, ...e.gist])
    assert.equal(e.left, queue.length - gone.size)
    queue = queue.filter((i) => !gone.has(i.message.id))
    out.push(e)
  }
  return out
}

test('a single message and a small burst arrive whole', () => {
  const one = msg('Orbit', 'DONE: parser\nFiles: a.ts')
  assert.match(planEnvelope([one]).text, /^\[Swarm message #\d+ from Orbit \(builder\) to you · \w{6}\]\nDONE: parser\nFiles: a\.ts\n\(Reply with/)
  const two = [msg('Orbit', 'first\nline'), msg('Pike', 'second', { quiet: true })]
  const e = planEnvelope(two)
  assert.match(e.text, /^\[2 swarm messages to you, #2 to #3 · \w{6}\]\n#\d+ From Orbit \(builder\):\nfirst\nline\n\n#\d+ From Pike \(builder\) \[cc: for your information, do not reply\]: second/)
  assert.deepEqual([e.full.length, e.gist.length, e.left], [2, 0, 0])
})

test('the user comes first, then what needs an answer, whatever arrived before', () => {
  const items = [msg('Echo', 'DONE: a'), msg('Pike', 'cc note', { quiet: true }), msg('Quill', 'REVIEW: b'), msg('Orbit', 'BLOCKED: c'),
    msg('Tasks', '[Task result] t1', { task: { id: 't1', version: 4 } }), msg('Sable', 'question: d?'), msg('user', 'Stop and report.')]
  assert.deepEqual(froms(inboxOrder(items)), ['user', 'Orbit', 'Tasks', 'Sable', 'Quill', 'Echo', 'Pike'])
})

test('a flood by one member neither hides the others nor changes its own order', () => {
  const flood = Array.from({ length: 200 }, (_, i) => msg('Echo', `DONE: step ${i}`))
  const rest = ['Quill', 'Orbit', 'Pike', 'Sable'].map((n) => msg(n, 'DONE: only one'))
  const order = inboxOrder([...flood, ...rest])
  assert.deepEqual(froms(order).slice(0, 5), ['Echo', 'Quill', 'Orbit', 'Pike', 'Sable'])
  const echo = order.filter((i) => i.message.from === 'Echo').map((i) => i.message.seq!)
  assert.deepEqual(echo, [...echo].sort((a, b) => a - b))
})

test('the only report of a quiet member goes out at once, however many questions keep coming', () => {
  for (const kind of ['REVIEW', 'DONE', 'cc']) {
    const rare = msg('Quill', `${kind}: only one\n${'r'.repeat(1500)}`, { quiet: kind === 'cc' || undefined })
    const busy = ['Echo', 'Sable', 'Pike', 'Orbit'].flatMap((n) => Array.from({ length: 16 }, (_, i) => msg(n, `QUESTION: ${i}\n${'q'.repeat(1700)}`)))
    const first = planEnvelope([rare, ...busy])
    assert.ok([...first.full, ...first.gist].includes(rare.message.id), kind)
  }
})

test('an old report of a busy member goes out while its own questions keep coming', () => {
  let queue = Array.from({ length: 40 }, (_, i) => msg('Orbit', `DONE: old ${i} ${'d'.repeat(180)}\n${'d'.repeat(1500)}`))
  const last = queue.at(-1)!.message.id
  let turns = 0
  for (; queue.some((i) => i.message.id === last); turns++) {
    assert.ok(turns < 10, 'still waiting')
    while (queue.length < 90) queue.push(msg('Orbit', `QUESTION: new ${'q'.repeat(180)}\n${'q'.repeat(1700)}`))
    const e = planEnvelope(queue)
    const gone = new Set([...e.full, ...e.gist])
    queue = queue.filter((i) => !gone.has(i.message.id))
  }
  assert.equal(turns, 4)
})

test('an envelope says when older messages of a sender still wait behind its urgent ones', () => {
  const old = Array.from({ length: 60 }, (_, i) => msg('Orbit', `DONE: step ${i} ${'d'.repeat(180)}\n${'d'.repeat(900)}`))
  const urgent = msg('Orbit', 'BLOCKED: which one?')
  const e = planEnvelope([...old, urgent, msg('Pike', 'DONE: all')])
  assert.ok(e.full.includes(urgent.message.id))
  assert.match(e.text, new RegExp(`${e.left} more wait for your next turn\\. Among them are older ones than you read here, from Orbit \\(${e.left}\\)\\.`))
})

test('old notes do not take the place of the only open question', () => {
  const notes = Array.from({ length: 12 }, () => msg('Orbit', `DONE: ${'x'.repeat(290)}`, { quiet: true }))
  const question = msg('Orbit', 'QUESTION: can I change the schema?')
  const e = planEnvelope([...notes, question, msg('user', 'u'.repeat(14_000))])
  assert.ok(e.full.includes(question.message.id))
})

test('a long text by the user does not hold back the team', () => {
  const e = planEnvelope([msg('user', 'u'.repeat(40_000)), msg('Orbit', `BLOCKED: x\n${'b'.repeat(900)}`), msg('Pike', 'DONE: y')])
  assert.equal(e.left, 0)
})

test('independent task reports are not declared outdated by a later one', () => {
  const e = planEnvelope(['t1', 't2', 't3'].map((id) => msg('Tasks', `[Task result] ${id} awaits your decision, v4`, { task: { id, version: 4 } })))
  assert.equal(e.full.length, 3)
  assert.match(e.text, /Each message stands on its own; only a report on the same task with a higher v replaces an earlier one\./)
})

test('the first line names one envelope only', () => {
  const all = drain(Array.from({ length: 300 }, (_, i) => msg(i % 2 ? 'Orbit' : 'Pike', `DONE: ${i} ${'x'.repeat(180)}\n${'x'.repeat(900)}`)))
  assert.ok(all.length > 2)
  for (const e of all) assert.ok(e.mark && e.text.startsWith(`${e.mark}\n`))
  assert.equal(new Set(all.map((e) => e.mark)).size, all.length)
  // Also for messages sent again and for those from before they had numbers.
  const old = [msg('Orbit', 'a', { seq: undefined }), msg('Pike', 'b')]
  assert.notEqual(planEnvelope(old).mark, planEnvelope(old).mark)
  assert.notEqual(planEnvelope(old.slice(1)).mark, planEnvelope(old.slice(1)).mark)
})

test('600 long reports: every one arrives once, prompts stay bounded, originals are named', () => {
  const kinds = ['QUESTION', 'REVIEW', 'DONE', 'BLOCKED', 'RESULT']
  const items = Array.from({ length: 600 }, (_, i) => msg(['Echo', 'Quill', 'Orbit', 'Pike', 'Sable'][i % 5], `${kinds[i % 5]}: item ${i}\n${'abc '.repeat(440)}`))
  const user = msg('user', `Change of plan.\n${'x'.repeat(5000)}`)
  const all = drain([...items, user])
  const ids = all.flatMap((e) => [...e.full, ...e.gist])
  assert.equal(new Set(ids).size, 601)
  assert.equal(ids.length, 601)
  assert.equal(all[0].full[0], user.message.id)
  assert.ok(all[0].text.includes('x'.repeat(5000)))
  for (const e of all) {
    assert.ok(e.text.length < ENVELOPE_CHARS + 1500, `${e.text.length} characters`)
    for (const id of e.gist) assert.ok(e.text.includes(`#${id.slice(1)} From`), 'the summary carries the number of the original')
    if (e.gist.length) assert.match(e.text, /Before you decide on one, open it with read_messages/)
  }
  // The full texts go to what needs an answer.
  const text = new Map(items.map((i) => [i.message.id, i.text]))
  for (const id of all[0].full.slice(1)) assert.match(text.get(id)!, /^(QUESTION|BLOCKED)/)
  assert.ok(all[0].full.length > 1)
})

test('a message larger than an envelope still goes out, and long user messages do not wait for each other forever', () => {
  const all = drain([msg('Orbit', `ASSIGN: ${'y'.repeat(ENVELOPE_CHARS * 2)}`), msg('user', 'u'.repeat(20_000)), msg('user', 'v'.repeat(20_000)), msg('user', 'w'.repeat(20_000))])
  assert.equal(all[0].full.length >= 1, true)
  assert.equal(new Set(all.flatMap((e) => [...e.full, ...e.gist])).size, 4)
  assert.ok(all.length <= 3)
})

test('the same words from two tasks are two messages', () => {
  const items = [msg('Orbit', 'DONE: tests pass'), msg('Orbit', 'DONE: tests pass')]
  assert.equal(planEnvelope(items).full.length, 2)
})

test('decisions that wait are read from the tasks themselves', () => {
  const t = (id: string, status: SwarmTask['status'], execution: SwarmTask['execution'] = 'delegated'): SwarmTask => ({ id, status, execution, version: 3 }) as SwarmTask
  assert.equal(leadSituation([t('a', 'running'), t('b', 'done'), t('own', 'awaiting_lead', 'lead')]), undefined)
  assert.equal(leadSituation([t('a', 'awaiting_lead'), t('b', 'failed')]), 'Tasks waiting for your decision now: a awaiting_lead v3, b failed v3.')
  assert.match(leadSituation(Array.from({ length: 20 }, (_, i) => t(`t${i}`, 'failed')))!, /and 8 more \(task_status\)\.$/)
})

test('a full queue refuses before accepting; the user keeps a reserve and one member cannot use up the room', () => {
  const waiting = (n: number, from = 'Echo'): SwarmMessage[] => Array.from({ length: n }, () => msg(from, 'x').message)
  assert.equal(refuseMessage(waiting(SENDER_LIMIT - 1), 'Echo', 'Lead'), undefined)
  assert.match(refuseMessage(waiting(SENDER_LIMIT), 'Echo', 'Lead')!, /^Not sent: 250 of your messages still wait for Lead/)
  assert.equal(refuseMessage(waiting(SENDER_LIMIT), 'Quill', 'Lead'), undefined)
  assert.match(refuseMessage(waiting(WAITING_LIMIT), 'Quill', 'Lead')!, /^Not sent: 1000 messages already wait/)
  assert.equal(refuseMessage(waiting(WAITING_LIMIT), 'user', 'Lead'), undefined)
  assert.match(refuseMessage(waiting(WAITING_LIMIT + 100), 'user', 'Lead')!, /^Not sent/)
})
