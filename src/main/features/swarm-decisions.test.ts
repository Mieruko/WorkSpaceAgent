import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentStatus } from '../../shared/types'
import type { SwarmMember, SwarmMemberState } from '../../shared/features/swarm'
import type { MainContext } from '../context'
import type { ComposerState, OnSubmit, PromptOptions, TurnRecord } from './prompt-evidence'
import { fileArchive } from './swarm-archive'
import { swarmStore } from './swarm-store'
import { SwarmHub, type SwarmDeps } from './swarm'
import { parseVerdict } from './swarm-tasks'
import { swarmToolHandler } from './swarm-tools'

/** What the Lead is told, must have read and must have settled: hub, MCP tools, store and journal are the real ones. */

const members: SwarmMember[] = [
  { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
  { paneId: 'p-atlas', name: 'Atlas', role: 'builder', agent: 'codex' },
  { paneId: 'p-nova', name: 'Nova', role: 'reviewer', agent: 'codex' }
]
const READY = ['─'.repeat(90), '❯ ', '─'.repeat(90)].join('\n')

function team(t: TestContext, over: Partial<SwarmDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-decide-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'swarms.json')
  const status = new Map<string, AgentStatus>(members.map(m => [m.paneId, 'idle']))
  const typed: Array<{ pane: string; text: string }> = []
  let clock = 1_000_000
  let submit: (text: string, done: OnSubmit, options?: PromptOptions) => void = (_text, done) => done(true)
  let full = false
  let verify = async (): Promise<void> => undefined
  let merges = 0
  const open = () => {
    const store = swarmStore(file)
    return new SwarmHub({
      status: id => status.get(id), write: () => undefined, screen: () => READY, emit: () => undefined, notify: () => undefined, now: () => clock,
      restart: () => false, lastOutputAt: () => clock,
      sendPrompt: (pane, text, done, options) => { typed.push({ pane, text }); submit(text, done!, options) },
      save: d => store.save(d), checkpoint: d => store.save(d),
      journal: list => { if (full) throw new Error('ENOSPC: no space left on device'); store.journal(list) },
      archive: fileArchive(join(dir, 'archive')),
      timing: { settleMs: 1000, coalesceMs: 0 },
      tasks: {
        now: () => clock, prepare: async () => undefined, rootChanges: async () => [], sleep: async () => undefined, snapshot: async () => 'rev',
        verify: async () => { await verify(); return { status: 'passed', revision: 'rev', results: [{ command: 'npm test', exitCode: 0, output: 'ok', durationMs: 1 }] } },
        merge: async () => { merges++; return { mergedCommit: 'c', taskCommit: 't' } }
      },
      ...over
    }, store.load() ?? undefined)
  }
  let hub = open()
  const handle = swarmToolHandler(() => hub)
  const call = async (pane: string, name: string, args: Record<string, unknown> = {}) => (await handle({} as MainContext, pane, name, args))!
  const start = () => hub.start({ workspaceId: 'w', root: dir, mission: 'Build it', members })
  const tick = (ms = 1500): void => { clock += ms; hub.pump() }
  const task = async (title = 'Parser rewrite'): Promise<string> => {
    const made = await call('p-lead', 'create_tasks', { tasks: [{ title, spec: 'x', acceptance: ['works'], checks: ['npm test'] }] })
    return /t[0-9a-f]{8}/.exec(made.text)![0]
  }
  const accept = async (id: string) => {
    const seen = JSON.parse((await call('p-lead', 'inspect_task', { id, integrated: true })).text)
    const answer = await call('p-lead', 'decide_task', { id, action: 'record_integrated', expected_version: seen.evidence.version, revision: 'rev',
      reason: 'Seen working.', evidence: [{ criterion: 'works', evidence: 'npm test' }] })
    return { ...answer, seen, ok: !answer.isError && JSON.parse(answer.text).status === 'done' }
  }
  const lead = (): SwarmMemberState => hub.memberStates().find(m => m.name === 'Lead')!
  return { call, start, tick, task, accept, lead, status, typed, dir,
    get hub() { return hub }, reopen: () => { hub = open() }, now: () => clock, merges: () => merges,
    setSubmit: (f: typeof submit) => { submit = f }, setFull: (v: boolean) => { full = v }, setVerify: (f: typeof verify) => { verify = f } }
}
/** More messages than the live history keeps. As in the app, one save covers a burst of them. */
function flood(f: ReturnType<typeof team>): void {
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps, { save } = deps, id = f.hub.snapshot().swarms[0].id
  let last: Parameters<typeof save>[0] | undefined
  deps.save = d => { last = d }
  for (let i = 0; i < 1100; i++) f.hub.send(id, 'Lead', 'user', `Note ${i}`)
  deps.save = save
  if (last) save(last)
}
const long = (kind: string, last: string): string => `${kind}: see below\n${'Detail of the run. '.repeat(60)}\n${last}`

test('a condition in the last line of a report the Lead only has as a summary stops the acceptance until it is settled', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  // Its reports pile up while the Lead works.
  f.status.set('p-lead', 'working')
  for (let i = 0; i < 40; i++) await f.call('p-atlas', 'send_message', { to: 'Lead', text: long('DONE', `Run ${i}.`) })
  const last = 'Do not accept before the key is rotated.'
  assert.equal((await f.call('p-nova', 'send_message', { to: 'coordinator', text: long('REVIEW', last), task: 'Parser rewrite' })).isError, undefined)
  const first = await f.accept(id)
  assert.equal(first.isError, true)
  assert.match(first.text, /^Not decided\. One message to you/)
  assert.ok(first.text.includes(last))
  assert.equal(first.seen.messages_to_settle.length, 1)
  assert.match(first.seen.messages_to_settle[0], /^#41 from Nova, REVIEW, full text not read: REVIEW: see below/)
  // It has the text now. That is not an answer.
  const again = await f.accept(id)
  assert.match(again.text, /#41 From Nova .*\[you have the full text\]/)
  assert.ok(!again.text.includes(last))
  const settled = await f.call('p-lead', 'resolve_messages', { ids: [41], outcome: 'fixed', reason: 'The key was rotated at 10:40.' })
  assert.equal(settled.text, 'Settled: #41. Nothing else is open.')
  assert.equal((await f.accept(id)).ok, true)
})

test('a blocker that arrives between reading and accepting, or while the checks run, still counts', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  const blocked = (n: number) => f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id} loses data, case ${n}` })
  f.setVerify(async () => { await blocked(1) })
  const during = await f.accept(id)
  assert.equal(during.ok, false)
  assert.equal(during.isError, true)
  assert.match(during.text, /^Not decided\.[\s\S]*#1 From Atlas[\s\S]*case 1/)
  f.setVerify(async () => undefined)
  assert.match((await f.accept(id)).text, /#1 From Atlas[^\n]*\[you have the full text\]/)
  await blocked(2)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1, 2], outcome: 'fixed', reason: 'x' })).text, /Not read in full yet: 2/)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Case 1 is covered.' })).text, /Still open: #2/)
  assert.match((await f.accept(id)).text, /case 2/)
  await f.call('p-lead', 'resolve_messages', { ids: [2], outcome: 'accepted_risk', reason: 'Only on a full disk; listed in the report.' })
  assert.equal((await f.accept(id)).ok, true)
})

test('what the Lead reads while its decision waits was not weighed by it', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  // The CLI goes on while a long tool call runs.
  f.setVerify(async () => {
    await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id} was measured on the old build` })
    await f.call('p-lead', 'read_messages', { ids: [1] })
  })
  const during = await f.accept(id)
  assert.equal(during.isError, true)
  assert.match(during.text, /^Not decided\.[\s\S]*#1 From Atlas \([^)]*weigh it; it came after you decided[^)]*\).*\[you have the full text\]/)
  f.setVerify(async () => undefined)
  assert.equal((await f.accept(id)).ok, true)
})

test('a decision that waits ends with the conversation that made it, also when nothing is left to read', async t => {
  let tokens = 120_000, at = 1
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at } : undefined, resumed: () => true })
  f.start()
  const id = await f.task()
  f.setVerify(async () => { tokens = 9_000, at = 2 })
  const lost = await f.accept(id)
  assert.equal(lost.isError, true)
  assert.match(lost.text, /^Not decided\. Your conversation was compacted or your CLI was replaced/)
  f.setVerify(async () => undefined)
  assert.equal((await f.accept(id)).ok, true)
})

test('a message about no known task is shown for sorting; other tasks, cc and thanks hold nothing', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  const other = await f.task('Settings page layout')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: 'BLOCKED: the settings page layout is broken' })
  await f.call('p-atlas', 'send_message', { to: 'Nova', cc: 'Lead', text: `BLOCKED: ${id} waits for you` })
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: 'Thanks!' })
  assert.equal((await f.accept(id)).ok, true, 'nothing here is about the parser')
  const next = await f.task('Parser speed')
  await f.call('p-nova', 'send_message', { to: 'Lead', text: 'QUESTION: may I drop Windows 10?' })
  assert.match((await f.accept(next)).text, /about an unknown task[\s\S]*give resolve_messages its task instead/)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [5], reason: 'About the layout.', task: 'Settings page layout' })).text, /Sorted: #5\. Still open: #1, #5/)
  assert.equal((await f.accept(next)).ok, true)
  assert.equal((await f.accept(other)).isError, true)
  assert.match((await f.call('p-nova', 'resolve_messages', { ids: [5], outcome: 'answered', reason: 'x' })).text, /Only the Lead/)
  assert.match((await f.call('p-atlas', 'send_message', { to: 'Lead', text: 'BLOCKED: x', task: 'Nothing like it' })).text, /No such task[\s\S]*Nothing was sent/)
})

test('a question is settled by the message that the Lead gives as its answer, a blocker needs an explicit outcome', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  const settled = (): unknown[] => f.hub.snapshot().messages!.filter(m => m.resolved).map(m => [m.seq, m.resolved!.outcome, m.resolved!.reason])
  const say = (text: string, more: Record<string, unknown> = {}, to = 'Atlas') => f.call('p-lead', 'send_message', { to, text, ...more })
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `QUESTION: ${id}: tabs or spaces?` })
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id}: no key` })
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `QUESTION: ${id}: which key?\nBLOCKED: nothing works without it` })
  assert.match((await say('DECISION: use the old key', { answers: [3] })).text, /refused[\s\S]*Not read in full yet: 3/)
  await f.call('p-lead', 'read_messages', { ids: [2, 3] })
  await say('QUESTION: about #1, which file do you mean?')
  await say('DECISION: #1 has to wait')
  assert.deepEqual(settled(), [], 'naming a question is no answer')
  assert.match((await say('DECISION: the key is in the vault', { answers: [2] })).text, /refused[\s\S]*#2[\s\S]*BLOCKED[\s\S]*resolve_messages/)
  assert.match((await say('DECISION: the key is in the vault', { answers: [3] })).text, /refused[\s\S]*#3[\s\S]*BLOCKED/)
  assert.match((await say('DECISION: spaces', { answers: [1] }, 'Nova')).text, /refused[\s\S]*#1[\s\S]*Atlas/)
  assert.match((await say('DECISION: spaces', { answers: [77] })).text, /refused[\s\S]*77/)
  assert.deepEqual(settled(), [])
  assert.doesNotMatch((await say('DECISION: see the plan', { answers: [] })).text, /refused/)
  const before = f.hub.snapshot().messages!.length
  assert.doesNotMatch((await say('DECISION: spaces', { answers: [1] })).text, /refused/)
  assert.deepEqual(settled(), [[1, 'answered', `Answered in #${before + 1}.`]])
  assert.match((await f.accept(id)).text, /2 messages[\s\S]*#2[\s\S]*#3/)
})

test('the same words sent again as an answer settle the question although no second message is queued', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `QUESTION: ${id}: tabs or spaces?` })
  f.status.set('p-atlas', 'working')
  await f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DECISION: spaces' })
  assert.match((await f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DECISION: spaces', answers: [1] })).text, /Already pending #2/)
  assert.equal(f.hub.snapshot().messages![0].resolved?.reason, 'Answered in #2.')
})

test('a report of a failure that the Lead forgot is shown again before the acceptance', async t => {
  let tokens = 90_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: 1 } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id}: ready\nChecks: parser test → fail` })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  f.tick()
  tokens = 20_000
  f.tick()
  const held = await f.accept(id)
  assert.equal(held.ok, false)
  assert.match(held.text, /parser test → fail/)
  assert.equal((await f.accept(id)).ok, true)
})

test('a conversation taken up from a summary while the app was closed is a forgotten one', async t => {
  let tokens = 90_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: 1 } : undefined, resumed: () => true })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id}: ready\nChecks: parser test → fail` })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  for (const [now, forgotten] of [[88_000, false], [20_000, true]] as const) {
    f.tick()
    tokens = now
    f.reopen()
    f.status.set('p-lead', 'idle')
    f.hub.resume(swarm.id)
    f.tick()
    const seen = JSON.parse((await f.call('p-lead', 'inspect_task', { id })).text)
    assert.equal(/full text not read/.test(JSON.stringify(seen.messages_to_settle ?? '')), forgotten, String(now))
  }
  assert.match((await f.accept(id)).text, /parser test → fail/)
  assert.equal((await f.accept(id)).ok, true)
})

test('a report is not read when the refusal that carries it could not be saved', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id} is ready` })
  f.setFull(true)
  assert.match((await f.accept(id)).text, /ENOSPC/)
  f.setFull(false)
  assert.match((await f.accept(id)).text, /is ready/)
  assert.equal((await f.accept(id)).ok, true)
})

test('what the Lead knew and settled survives two restarts; a compaction takes the texts away but not the outcome', async t => {
  let tokens = 90_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: 1 } : undefined })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id}: no key` })
  await f.call('p-nova', 'send_message', { to: 'Lead', text: `REVIEW: ${id}: must fix\nLast line.` })
  await f.call('p-lead', 'read_messages', { ids: [1, 2] })
  await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Key added.' })
  f.tick()
  assert.ok(!(await f.accept(id)).text.includes('Last line.'))
  tokens = 20_000
  f.tick()
  const forgotten = await f.accept(id)
  assert.ok(forgotten.text.includes('Last line.'), 'the CLI compacted by itself')
  assert.match(forgotten.text, /One message/)
  for (let i = 0; i < 2; i++) {
    f.reopen()
    const saved = f.hub.snapshot()
    assert.deepEqual(saved.messages!.map(m => m.resolved?.outcome), ['fixed', undefined])
    assert.equal(typeof saved.messages![1].deliveries!['p-lead'].read, 'number')
    assert.ok(saved.swarms.find(s => s.id === swarm.id)!.leadSince)
  }
})

test('a full disk settles and marks nothing: the decision stays held and goes through once it is saved', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id}: no key` })
  f.setFull(true)
  assert.match((await f.accept(id)).text, /could not be marked as read: could not save swarm messages\. ENOSPC/)
  f.setFull(false)
  assert.match((await f.accept(id)).text, /no key/)
  f.setFull(true)
  const failed = await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'x' })
  assert.deepEqual([failed.isError, /Nothing was recorded.*ENOSPC/.test(failed.text)], [true, true])
  assert.equal((await f.accept(id)).isError, true)
  f.setFull(false)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'x' })).text, /Settled: #1/)
  assert.equal((await f.accept(id)).ok, true)
})

test('a word of the user that the Lead has not seen holds every decision, even when its terminal is in doubt', async t => {
  const f = team(t)
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  f.setSubmit((_text, done) => done(false, 'edited'))
  f.hub.send(swarm.id, 'user', 'Lead', 'Stop. Do not merge the parser.')
  f.tick()
  assert.equal(f.hub.snapshot().messages![0].status, 'unconfirmed')
  assert.match((await f.accept(id)).text, /From the user \(read it\):\nStop\. Do not merge the parser\./)
  assert.equal(f.hub.snapshot().messages![0].status, 'unconfirmed', 'the terminal still needs a look')
  assert.equal((await f.accept(id)).ok, true, 'it has read it and decides')
})

test('a requirement is not verified over an open review of finished work, nor is the mission complete', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  assert.equal((await f.accept(id)).ok, true)
  await f.call('p-nova', 'send_message', { to: 'Lead', text: `REVIEW: ${id}: the last row is lost` })
  const quality = (version: number, status: string, extra = {}) => f.call('p-lead', 'update_quality', { expected_version: version, reason: 'r', revision: 'rev',
    criteria: [{ id: 'saves', requirement: 'Saves', status, evidence: 'seen', revision: 'rev' }], ...extra })
  assert.equal((await quality(0, 'unverified')).isError, undefined, 'an honest open requirement needs no reading')
  assert.match((await quality(1, 'verified')).text, /before saves is called verified[\s\S]*the last row is lost/)
  await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Row kept; test added.' })
  assert.equal((await quality(1, 'verified')).isError, undefined)
  await f.call('p-nova', 'send_message', { to: 'Lead', text: `REVIEW: ${id}: and the header` })
  assert.match((await quality(2, 'verified', { complete: true, integration: ['app'], report: 'done' })).text, /before the mission is called complete[\s\S]*and the header/)
})

test('open blockers outlive the history limit while there is work to decide', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-nova', 'send_message', { to: 'Lead', text: `BLOCKED: ${id}: the oldest message` })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  flood(f)
  f.tick()
  f.reopen()
  assert.ok(f.hub.snapshot().messages!.length < 1000)
  assert.equal(f.hub.snapshot().messages![0].text, `BLOCKED: ${id}: the oldest message`)
})

test('a team that only talks keeps a bounded history; an ask whose original is lost must still be settled', async t => {
  let broken = false
  const f = team(t)
  const archive = (f.hub as unknown as { deps: SwarmDeps }).deps.archive!
  const find = archive.find.bind(archive)
  archive.find = (id, seqs) => { if (broken) throw new Error('EACCES: permission denied'); return find(id, seqs).filter(m => m.seq !== 2) }
  f.start()
  for (let i = 0; i < 700; i++) {
    if (i % 200 === 0) f.status.set('p-lead', 'working')
    await f.call('p-nova', 'send_message', { to: 'Lead', text: `REVIEW: part ${i} is wrong` })
    if (i % 200 === 199 || i === 699) await f.call('p-lead', 'read_messages', { limit: 200 })
  }
  f.tick()
  assert.ok(f.hub.snapshot().messages!.length <= 510, String(f.hub.snapshot().messages!.length))
  // Settling one of them needs no task, and brings back only that one.
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [5], outcome: 'fixed', reason: 'Redone.' })).text, /Settled: #5\./)
  assert.ok(f.hub.snapshot().messages!.length <= 510)
  const id = await f.task()
  broken = true
  const refused = await f.accept(id).catch((error: Error) => ({ text: error.message, ok: false }))
  assert.equal(refused.ok, false)
  assert.match((await f.call('p-lead', 'decide_task', { id, action: 'record_integrated', expected_version: 0, revision: 'rev', reason: 'x', evidence: [{ criterion: 'works', evidence: 'x' }] })).text,
    /Not decided[\s\S]*#1, #2[\s\S]*EACCES/)
  broken = false
  const held = await f.accept(id)
  assert.match(held.text, /699 messages/)
  const all = f.hub.snapshot().messages!.filter(m => /^REVIEW/.test(m.text)).map(m => m.seq!)
  assert.ok(new Set(all).size >= 699)
  assert.match(f.hub.snapshot().messages!.find(m => m.seq === 2)!.text, /#2 is gone from the archive/)
  assert.doesNotMatch((await f.call('p-lead', 'resolve_messages', { ids: all, outcome: 'fixed', reason: 'All parts were redone.' })).text, /Nothing was recorded/)
  assert.equal((await f.accept(id)).ok, true)
})

test('what was settled right after it came back from the archive stays settled when the app is killed', async t => {
  let saving = true
  const f = team(t, { resumed: () => true })
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps, save = deps.save
  deps.save = d => { if (saving) save(d) }
  const swarm = f.start()
  f.status.set('p-lead', 'working')
  await f.call('p-nova', 'send_message', { to: 'Lead', text: 'BLOCKED: never ship without the licence file' })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  flood(f)
  assert.deepEqual(f.hub.snapshot().swarms[0].filed, [{ seq: 1 }])
  saving = false
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'The file is in place.' })).text, /Settled: #1/)
  f.reopen()
  f.status.set('p-lead', 'idle')
  f.hub.resume(swarm.id)
  const id = await f.task()
  assert.equal((await f.accept(id)).ok, true)
  assert.equal(f.hub.snapshot().messages!.find(m => m.seq === 1)?.resolved?.outcome, 'fixed')
})

test('a blocker from before the first task is still there when its task is decided', async t => {
  const f = team(t)
  f.start()
  f.status.set('p-lead', 'working')
  await f.call('p-nova', 'send_message', { to: 'Lead', text: 'BLOCKED: never ship without the licence file' })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  flood(f)
  f.tick()
  f.reopen()
  assert.ok(f.hub.snapshot().messages!.length < 1000)
  f.status.set('p-lead', 'idle')
  f.hub.resume(f.hub.snapshot().swarms[0].id)
  const id = await f.task()
  const held = await f.accept(id)
  assert.equal(held.ok, false)
  assert.match(held.text, /#1 From Nova[\s\S]*licence file/)
})

test('thanks, a list number or an emoji around it does not hide a blocker or a failure sent to the Lead', async t => {
  for (const say of [(id: string) => `BLOCKED: ${id} is unsafe. No reply needed.`, (id: string) => `Thanks\nBLOCKED: ${id} failed`,
    (id: string) => `Confirmed: ${id} fails on Windows`, () => '🚫 BLOCKED: do not merge', () => 'OK\n2) BLOCKED: do not merge']) {
    const f = team(t)
    f.start()
    const id = await f.task()
    f.status.set('p-lead', 'working')
    await f.call('p-atlas', 'send_message', { to: 'Lead', text: say(id) })
    const held = await f.accept(id)
    assert.equal(held.ok, false, say(id))
    assert.ok(held.text.includes(say(id)))
  }
})

test('an answer settles a question only when it goes to the member that asked, and wakes it', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  const ask = (pane: string, text: string) => f.call(pane, 'send_message', { to: 'Lead', text: `QUESTION: ${id}: ${text}` })
  const say = (more: Record<string, unknown>) => f.call('p-lead', 'send_message', { text: 'OK', ...more })
  const settled = (): unknown[] => f.hub.snapshot().messages!.filter(m => m.resolved).map(m => m.seq)
  await ask('p-atlas', 'may I drop the table?')
  f.hub.onStatus('p-atlas', 'exited')
  assert.match((await say({ to: 'all', answers: [1] })).text, /refused[\s\S]*#1[\s\S]*Atlas[\s\S]*resolve_messages[\s\S]*Nothing was sent/)
  await ask('p-nova', 'is this fine?')
  await f.call('p-lead', 'read_messages', { ids: [2] })
  assert.match((await say({ to: 'user', cc: 'Nova', answers: [2] })).text, /refused[\s\S]*#2[\s\S]*Nova/)
  assert.deepEqual(settled(), [])
  // The loop guard would leave the answer waiting for some other message.
  const lead = (f.hub as unknown as { panes: Map<string, { depth?: number }> }).panes.get('p-lead')!
  lead.depth = 41
  assert.match((await say({ to: 'Nova', answers: [2] })).text, /refused[\s\S]*#2/)
  lead.depth = 0
  assert.match((await say({ to: 'Nova', answers: [2] })).text, /^Accepted for Nova/)
  assert.deepEqual(settled(), [2])
  const { quiet, deliveries } = f.hub.snapshot().messages!.at(-1)!
  assert.deepEqual([quiet, Object.keys(deliveries!)], [undefined, ['p-nova']], 'it wakes Nova')
  assert.match((await f.accept(id)).text, /One message[\s\S]*#1/)
})

test('the same question asked again about a later version of the task is a new question', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  const ask = () => f.call('p-atlas', 'send_message', { to: 'Lead', text: `QUESTION: ${id}: proceed?` })
  await ask()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  await f.call('p-lead', 'decide_task', { id, action: 'verify', expected_version: 0, reason: 'Look again.' })
  f.status.set('p-lead', 'working')
  await ask()
  const asks = () => f.hub.snapshot().messages!.filter(m => /^QUESTION/.test(m.text))
  assert.equal(asks().length, 2)
  assert.doesNotMatch((await f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DECISION: yes', answers: [1] })).text, /refused/)
  assert.deepEqual(asks().map(m => m.resolved?.outcome), ['answered', undefined])
  assert.equal((await f.accept(id)).ok, false)
})

test('a verified requirement whose words change is verified anew; completion looks at every verified one', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  const quality = (version: number, requirement: string, extra = {}) => f.call('p-lead', 'update_quality', { expected_version: version, reason: 'r', revision: 'rev',
    criteria: [{ id: 'saves', requirement, status: 'verified', evidence: 'seen', revision: 'rev' }], ...extra })
  assert.equal((await quality(0, 'Saves A')).isError, undefined)
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: 'BLOCKED: saves B fails' })
  assert.equal((await quality(1, 'Saves A')).isError, undefined, 'nothing new is claimed')
  assert.match((await quality(2, 'Saves B')).text, /before saves is called verified[\s\S]*saves B fails/)
  await f.call('p-lead', 'cancel_tasks', { ids: [id] })
  await f.call('p-lead', 'resolve_messages', { ids: [1], reason: 'It came up there.', task: id })
  assert.match((await quality(2, 'Saves A', { complete: true, integration: ['app'], report: 'done' })).text, /before the mission is called complete[\s\S]*saves B fails/)
})

test('the size of the conversation just before the app closed decides whether the Lead forgot', async t => {
  for (const [sizes, resumed, forgotten] of [[[26_000, 31_000], 9_000, true], [[85_000, 99_000], 56_000, true], [[90_000, 60_000, 48_000], 48_000, false]] as const) {
    let tokens = 0
    const f = team(t, { context: pane => pane === 'p-lead' && tokens ? { tokens, at: 1 } : undefined, resumed: () => true })
    const swarm = f.start()
    const id = await f.task()
    f.status.set('p-lead', 'working')
    for (const size of sizes) {
      tokens = size
      f.tick()
    }
    await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id}: ready\nChecks: parser test → fail` })
    await f.call('p-lead', 'read_messages', { ids: [1] })
    f.reopen()
    f.status.set('p-lead', 'idle')
    tokens = resumed
    f.tick(1)
    f.hub.resume(swarm.id)
    f.tick()
    assert.equal((await f.accept(id)).ok, !forgotten, sizes.join())
  }
})

test('numbers stay unique and the oldest messages leave first, also after some came back from the archive', async t => {
  const f = team(t, { resumed: () => true })
  const swarm = f.start()
  f.status.set('p-lead', 'working')
  for (let i = 1; i <= 501; i++) {
    await f.call('p-nova', 'send_message', { to: 'Lead', text: `BLOCKED: reason ${i}` })
    if (i % 200 === 0 || i === 501) await f.call('p-lead', 'read_messages', { limit: 200 })
  }
  for (let i = 1; i < 500; i++) f.hub.send(swarm.id, 'Lead', 'user', `Note ${i}`)
  for (let i = 0; i < 500; i += 50)
    assert.match((await f.call('p-lead', 'resolve_messages', { ids: Array.from({ length: 50 }, (_x, n) => i + n + 1), outcome: 'fixed', reason: 'Done.' })).text, /^Settled/)
  f.reopen()
  f.status.set('p-lead', 'idle')
  f.hub.resume(swarm.id)
  await f.call('p-lead', 'send_message', { to: 'user', text: 'Hello again' })
  assert.equal(f.hub.snapshot().messages!.find(m => m.text === 'Hello again')!.seq, 1001)
  const seqs = f.hub.snapshot().messages!.map(m => m.seq)
  assert.equal(new Set(seqs).size, seqs.length)
  const held = await f.accept(await f.task())
  assert.match(held.text, /One message[\s\S]*#501[\s\S]*reason 501/)
})

test('a report about unfinished work is still there when the Lead has forgotten it; one from before the last acceptance is not', async t => {
  let tokens = 120_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  const report = async (text: string): Promise<void> => {
    f.status.set('p-lead', 'working')
    await f.call('p-atlas', 'send_message', { to: 'Lead', text: `RESULT: ${id}: see below\n${text}` })
    await f.call('p-lead', 'read_messages', { limit: 5 })
  }
  const forget = (): void => {
    for (const size of [120_000, 12_000]) {
      tokens = size
      f.tick()
    }
  }
  await report('Corrupt payload.')
  flood(f)
  assert.ok(!f.hub.snapshot().messages!.some(m => /Corrupt/.test(m.text)), 'what the Lead has read need not stay')
  forget()
  assert.match((await f.accept(id)).text, /Corrupt payload\./)
  assert.equal((await f.accept(id)).ok, true)
  await report('It fails in the field.')
  flood(f)
  forget()
  const seen = JSON.parse((await f.call('p-lead', 'inspect_task', { id })).text)
  await f.call('p-lead', 'decide_task', { id, action: 'revise', expected_version: seen.evidence.version, reason: 'Field failure.' })
  const held = await f.accept(id)
  assert.match(held.text, /One message[\s\S]*It fails in the field\./)
  assert.equal((await f.accept(id)).ok, true)
})

test('a waiting message sent again with its task holds that task', async t => {
  const f = team(t, { resumed: () => true })
  const swarm = f.start()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  const send = (text: string, more = {}) => f.call('p-atlas', 'send_message', { to: 'Lead', text, ...more })
  await send('BLOCKED: error')
  await send('DONE: all green but one')
  // As an older version saved it.
  const store = swarmStore(join(f.dir, 'swarms.json')), saved = store.load() as Parameters<typeof store.save>[0]
  for (const m of saved.messages!) { delete m.about; delete m.aboutVersions }
  store.save(saved)
  f.reopen()
  f.hub.resume(swarm.id)
  for (const text of ['BLOCKED: error', 'DONE: all green but one']) {
    assert.match((await send(text, { task: id })).text, /^Accepted/)
    assert.match((await send(text, { task: id })).text, /^Already pending/)
  }
  assert.match((await f.accept(id)).text, /2 messages[\s\S]*#3[\s\S]*BLOCKED: error[\s\S]*#4[\s\S]*all green but one/)
})

test('words that still wait somewhere are new to the Lead once it settled them, or for another state of the task', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  for (const pane of ['p-lead', 'p-nova']) f.status.set(pane, 'working')
  const say = (to: string, text: string, more = {}) => f.call('p-atlas', 'send_message', { to, text, ...more })
  const read = (...ids: number[]) => f.call('p-lead', 'read_messages', { ids })
  const revise = async (): Promise<void> => {
    const { evidence } = JSON.parse((await f.call('p-lead', 'inspect_task', { id })).text)
    assert.equal((await f.call('p-lead', 'decide_task', { id, action: 'revise', expected_version: evidence.version, reason: 'Again.' })).isError, undefined)
  }
  // The copy that waits was settled together with the one the Lead has read.
  const ask = `QUESTION: ${id}: which folder?`
  await say('Lead', ask)
  await read(1)
  await say('Lead', ask)
  await f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DECISION: the config folder', answers: [1] })
  assert.match((await say('Lead', ask)).text, /^Accepted/)
  assert.match((await f.accept(id)).text, /which folder\?/)
  await f.call('p-lead', 'resolve_messages', { ids: [4], outcome: 'answered', reason: 'As before.' })
  // Nova has not read it yet and does not get it twice.
  const fails = 'BLOCKED: disk corrupt'
  await say('all', fails, { task: id })
  await read(5)
  await f.call('p-lead', 'resolve_messages', { ids: [5], outcome: 'fixed', reason: 'Replaced.' })
  assert.match((await say('all', fails, { task: id })).text, /^Accepted/)
  assert.deepEqual(Object.keys(f.hub.snapshot().messages!.at(-1)!.deliveries!), ['p-lead'])
  assert.match((await say('all', fails, { task: id })).text, /^Already pending/)
  assert.match((await f.accept(id)).text, /#6[\s\S]*disk corrupt/)
  await f.call('p-lead', 'resolve_messages', { ids: [6], outcome: 'fixed', reason: 'Replaced.' })
  // Said about no task before the acceptance, and about this one after it.
  await say('Lead', 'DONE: check failed')
  assert.equal((await f.accept(id)).ok, true)
  await revise()
  assert.match((await say('Lead', 'DONE: check failed', { task: id })).text, /^Accepted/)
  assert.match((await f.accept(id)).text, /check failed/)
  assert.equal((await f.accept(id)).ok, true)
})

test('what the Lead said before a question is no answer to it', async t => {
  const f = team(t)
  f.start()
  f.tick()
  const id = await f.task()
  for (const pane of ['p-atlas', 'p-nova']) f.status.set(pane, 'working')
  const answer = { text: 'Use the recovery directory', answers: [2, 3] }
  await f.call('p-lead', 'send_message', { to: 'Atlas', text: answer.text })
  for (const pane of ['p-atlas', 'p-nova']) await f.call(pane, 'send_message', { to: 'Lead', text: `QUESTION: ${id}: where?` })
  await f.call('p-lead', 'read_messages', { ids: [2, 3] })
  assert.match((await f.call('p-lead', 'send_message', { to: 'Nova', cc: 'Atlas', ...answer })).text, /refused[\s\S]*#2[\s\S]*Atlas/)
  assert.doesNotMatch((await f.call('p-lead', 'send_message', { to: 'Atlas, Nova', ...answer })).text, /refused/)
  assert.deepEqual(f.hub.snapshot().messages!.slice(1, 3).map(m => m.resolved?.reason), ['Answered in #4.', 'Answered in #5.'])
})

test('a text longer than one answer comes in parts and counts as read with the last one', async t => {
  const f = team(t, { resumed: () => true })
  const swarm = f.start()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  const hidden = 'DO NOT INTEGRATE'
  f.hub.send(swarm.id, 'user', 'Lead', '漢😀'.repeat(3000) + `\n${hidden}\n` + 'ạ'.repeat(9400))
  const read = (args: object) => f.call('p-lead', 'read_messages', { ...args })
  /** Every part, as it arrives in the Lead's conversation. */
  const rest = async (tool: string, first: string): Promise<string> => {
    let all = first
    for (let text = first, n = 0; /more: true/.test(text.split('\n').find(l => l.startsWith('[Characters')) ?? ''); n++) {
      text = (await f.call('p-lead', tool, { more: true })).text
      assert.ok(Buffer.byteLength(text) <= 32_000 && n < 20)
      all += text.slice(text.indexOf('\n') + 1)
    }
    return all
  }
  const first = (await read({ ids: [1] })).text
  assert.ok(Buffer.byteLength(first) <= 32_000)
  assert.ok(!/\uFFFD|[\uD800-\uDBFF]$/.test(first))
  assert.equal((await f.accept(id)).ok, false, 'one part is not the text')
  assert.ok((await rest('read_messages', first)).includes(hidden))
  assert.match((await read({ more: true })).text, /Nothing is left to show/)
  assert.equal((await f.accept(id)).ok, true)

  // The reviewer's finding stands in the middle of a long answer.
  const next = await f.task('Settings page')
  const store = swarmStore(join(f.dir, 'swarms.json')), saved = store.load() as Parameters<typeof store.save>[0]
  Object.assign(saved.tasks!.find(x => x.id === next)!, { review: { ...parseVerdict(`CHANGES REQUIRED\n${'a'.repeat(27_000)}\nHIGH: ${hidden}\n${'b'.repeat(27_000)}`), revision: 'rev' } })
  store.save(saved)
  f.reopen()
  f.hub.resume(swarm.id)
  const decide = () => f.call('p-lead', 'decide_task', { id: next, action: 'record_integrated', expected_version: f.hub.snapshot().tasks!.find(x => x.id === next)!.version,
    revision: 'rev', reason: 'Seen working.', evidence: [{ criterion: 'works', evidence: 'npm test' }] })
  const inspect = () => f.call('p-lead', 'inspect_task', { id: next })
  const refused = await decide()
  assert.match(refused.text, /have not read all of the review/)
  const start = (await inspect()).text
  assert.match((await decide()).text, /have not read all of the review/)
  assert.ok((await rest('inspect_task', start)).includes(hidden))
  assert.equal((await decide()).isError, undefined)
})

test('a requirement list as long as the answer does not push out the texts that count as read', async t => {
  const f = team(t)
  f.start()
  await f.task()
  for (let i = 0; i < 6; i++) await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${i} ${'x'.repeat(1700)} end ${i}` })
  const criteria = Array.from({ length: 100 }, (_x, i) => ({ id: `persistent-account-readiness-after-reload-${i}`, requirement: 'r', status: 'verified', evidence: 'seen', revision: 'rev' }))
  const answer = await f.call('p-lead', 'update_quality', { expected_version: 0, reason: 'r', revision: 'rev', criteria })
  assert.match(answer.text, /and 95 more are called verified/)
  assert.ok(answer.text.length < 10_000, String(answer.text.length))
  const read = f.hub.snapshot().messages!.filter(m => m.deliveries!['p-lead'].read)
  assert.ok(read.length > 2 && read.every(m => arrives(answer).includes(m.text)))
})

test('what the Lead read right before a crash is shown again: how much it knew then was not saved', async t => {
  let tokens = 26_000
  const f = team(t, { resumed: () => true, context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `DONE: ${id}: field failure` })
  // The full save waits a moment; the journal does not.
  deps.save = () => undefined
  tokens = 31_000
  f.tick()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  f.tick()
  f.reopen()
  tokens = 9000
  f.hub.resume(swarm.id)
  f.tick()
  assert.match((await f.accept(id)).text, /field failure/)
  assert.equal((await f.accept(id)).ok, true)
})

test('the notice that an original is gone has to be read before it can be settled', async t => {
  let lost = false
  let tokens = 120_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps, archive = deps.archive!
  deps.archive = { ...archive, find: (id, seqs) => lost ? [] : archive.find(id, seqs) }
  f.start()
  f.tick()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: 'BLOCKED: disk fails' })
  await f.call('p-lead', 'read_messages', { ids: [1] })
  flood(f)
  tokens = 10_000
  f.tick()
  lost = true
  const id = await f.task()
  const settle = () => f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Done.' })
  assert.match((await settle()).text, /Not read in full yet: 1/)
  assert.match((await f.accept(id)).text, /message #1 is gone from the archive/)
  assert.match((await settle()).text, /^Settled: #1/)
  assert.equal((await f.accept(id)).ok, true)
})

test('the rest of a long text belongs to the team, the conversation and the message it began with', async t => {
  let startedAt = 1
  const f = team(t, { info: () => ({ startedAt }) as never })
  const old = f.start()
  f.status.set('p-lead', 'working')
  const text = (end: string): string => '漢'.repeat(13_000) + end
  const lead = (args: object, tool = 'read_messages') => f.call('p-lead', tool, { ...args })
  f.hub.send(old.id, 'user', 'Lead', text('SECRET-A'))
  f.hub.send(old.id, 'user', 'Lead', text('END-B'))
  f.hub.send(old.id, 'user', 'Lead', 'Short.')
  const read = (n: number) => f.hub.snapshot().messages!.find(m => m.seq === n)!.deliveries!['p-lead'].read
  await lead({ ids: [1] })
  assert.match((await lead({ from: 'Atlas', more: true })).text, /The rest is of message #1/)
  assert.equal(read(1), undefined)
  assert.match((await lead({ ids: [1] })).text, /^\[Characters 1 to \d+ of \d+ of message #1\. It is not complete/)
  await lead({ ids: [2] })
  await lead({ ids: [3] })
  const crossed = await lead({ ids: [1], more: true })
  assert.equal(crossed.isError, true)
  assert.match(crossed.text, /The rest is of message #2/)
  assert.doesNotMatch(crossed.text, /END-B/)
  assert.deepEqual([read(1), read(2)], [undefined, undefined])
  assert.match((await lead({ ids: [2], more: true })).text, /of message #2\. This is the end[\s\S]*END-B/)
  assert.ok(read(2))
  // Another CLI in the same terminal has not seen the first part.
  await lead({ ids: [1] })
  startedAt = 2
  assert.match((await lead({ more: true })).text, /Nothing is left to show/)
  startedAt = 1
  await lead({ ids: [1] })
  f.hub.stop(old.id)
  const next = f.start()
  assert.notEqual(next.id, old.id)
  assert.match((await lead({ more: true })).text, /Nothing is left to show/)
  assert.equal(read(1), undefined)

  const ids = [await f.task('Settings page'), await f.task('Account page')]
  const tasks = (f.hub as unknown as { tasks: { get(id: string): object } }).tasks
  for (const id of ids) Object.assign(tasks.get(id), { review: { ...parseVerdict(`CHANGES REQUIRED\n${'a'.repeat(34_000)}\nNO MERGE ${id}`), revision: 'rev' } })
  for (const id of ids) assert.match((await lead({ id }, 'inspect_task')).text, new RegExp(`of task ${id}\\. It is not complete`))
  const other = await lead({ id: ids[0], more: true }, 'inspect_task')
  assert.equal(other.isError, true)
  assert.match(other.text, new RegExp(`The rest is of task ${ids[1]}`))
  assert.match((await lead({ more: true }, 'inspect_task')).text, new RegExp(`NO MERGE ${ids[1]}`))
})

test('a team that changes while its task is inspected gets nothing of the old one', async t => {
  let during = (): void => undefined
  const f = team(t)
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps
  const { snapshot } = deps.tasks!
  deps.tasks!.snapshot = async (...args) => { during(); return snapshot(...args) }
  for (const whole of [false, true]) {
    const old = f.start()
    const id = await f.task()
    await f.call('p-lead', 'update_quality', { expected_version: 0, reason: 'r', criteria: [{ id: 'old-goal', requirement: 'Parser rewrite', status: 'unverified' }] })
    during = () => { during = () => undefined; f.hub.stop(old.id); f.start() }
    const answer = await f.call('p-lead', 'inspect_task', whole ? {} : { id })
    assert.equal(answer.isError, true)
    assert.doesNotMatch(answer.text, /Parser rewrite|old-goal/)
    f.hub.stop(f.hub.snapshot().swarms.find(s => s.status === 'running')!.id)
  }
})

test('an answer that is on its way does not settle the same question asked again after it', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  f.status.set('p-atlas', 'working')
  f.status.set('p-lead', 'working')
  const ask = () => f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'QUESTION: what should I do?' })
  const answer = (answers?: number[]) => f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DECISION: use local mode.', ...(answers ? { answers } : {}) })
  await ask()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  await answer()
  await ask()
  assert.doesNotMatch((await answer([1])).text, /Already pending/)
  const now = f.hub.snapshot().messages!
  assert.deepEqual(now.map(m => m.resolved?.reason), ['Answered in #4.', undefined, 'Answered in #4.', undefined])
  // With nothing asked in between, the words that wait are the answer.
  await f.call('p-nova', 'send_message', { to: 'Lead', task: id, text: 'QUESTION: which mode?' })
  await f.call('p-lead', 'read_messages', { ids: [5] })
  await f.call('p-lead', 'send_message', { to: 'Nova', text: 'DECISION: local.' })
  assert.match((await f.call('p-lead', 'send_message', { to: 'Nova', text: 'DECISION: local.', answers: [5] })).text, /#6/)
  assert.equal(f.hub.snapshot().messages![4].resolved?.reason, 'Answered in #6.')
  assert.equal((await f.accept(id)).ok, true)
})

test('a blocker that is reported again after the Lead read it is not settled before the Lead knows', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  const blocked = () => f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: tests still fail' })
  const settle = (ids: number[]) => f.call('p-lead', 'resolve_messages', { ids, outcome: 'fixed', reason: 'Fixed in the parser.' })
  await blocked()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  await blocked()
  assert.match((await settle([1])).text, /^Settled: #1\..*Still open: #2/s)
  assert.match((await f.accept(id)).text, /#2 From Atlas[\s\S]*tests still fail/)
  await settle([2])
  assert.equal((await f.accept(id)).ok, true)
})

test('words sent to all once more for the Lead are not read twice by those who have them', async t => {
  const f = team(t)
  f.start()
  const id = await f.task()
  for (const pane of ['p-lead', 'p-nova']) f.status.set(pane, 'working')
  const say = () => f.call('p-atlas', 'send_message', { to: 'all', task: id, text: 'BLOCKED: disk fails' })
  const times = async (pane: string) => (await f.call(pane, 'read_messages', { ids: [1, 2] })).text.match(/disk fails/g)?.length
  await say()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  await say()
  assert.deepEqual(Object.keys(f.hub.snapshot().messages![1].deliveries!), ['p-lead'])
  const only = async (pane: string) => (await f.call(pane, 'read_messages', { ids: [2] })).text.includes('disk fails')
  assert.deepEqual([await times('p-nova'), await times('p-lead'), await times('p-atlas')], [1, 2, 2])
  assert.deepEqual([await only('p-nova'), await only('p-lead')], [false, true])
  await f.call('p-lead', 'resolve_messages', { ids: [1, 2], outcome: 'fixed', reason: 'New disk.' })
  assert.equal((await f.accept(id)).ok, true)
  flood(f)
  assert.ok(!f.hub.snapshot().messages!.some(m => m.seq! < 3), 'both are only in the archive')
  assert.deepEqual([await times('p-nova'), await times('p-atlas')], [1, 2])
  assert.deepEqual([await only('p-nova'), await only('p-lead')], [false, true])
})

test('what the Lead read counts by what came first, whatever the clock of the computer does', async t => {
  let tokens = 120_000
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id} loses data` })
  const read = () => f.call('p-lead', 'read_messages', { ids: [1] })
  const settle = () => f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })
  await read()
  // It forgets in the same millisecond, and then the clock is set back by an hour.
  tokens = 9000
  f.tick(0)
  assert.match((await settle()).text, /Not read in full yet: 1/)
  f.tick(-3_600_000)
  await read()
  assert.match((await settle()).text, /^Settled: #1/)
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: `BLOCKED: ${id} is slow` })
  await f.call('p-lead', 'read_messages', { ids: [2] })
  tokens = 120_000
  f.tick()
  tokens = 9000
  f.tick()
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [2], outcome: 'fixed', reason: 'x' })).text, /Not read in full yet: 2/)
})

for (const resumed of [false, true]) test(`what a call shows counts only for the CLI that made it, also when ${resumed ? 'its conversation goes on in a new one' : 'a fresh one takes over'}`, async t => {
  let startedAt = 1, during = (): void => undefined
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => resumed })
  const swarm = f.start()
  f.tick()
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps, { snapshot } = deps.tasks!
  deps.tasks!.snapshot = async (...args) => { during(); return snapshot(...args) }
  /** The terminal gets another CLI while the call waits for the code snapshot. */
  const replaced = async (call: () => ReturnType<typeof f.call>) => {
    during = () => { during = () => undefined; startedAt++; f.tick(1) }
    return call()
  }
  f.status.set('p-lead', 'working')
  const id = await f.task()
  const version = () => f.hub.snapshot().tasks!.find(x => x.id === id)!.version
  const decide = () => f.call('p-lead', 'decide_task', { id, action: 'record_integrated', expected_version: version(), revision: 'rev',
    reason: 'Seen working.', evidence: [{ criterion: 'works', evidence: 'npm test' }] })
  const tasks = (f.hub as unknown as { tasks: { get(id: string): object } }).tasks
  for (const size of [50, 35_000]) {
    Object.assign(tasks.get(id), { review: { status: 'valid', approved: false, notes: `HEAD: do not accept ${size}\n${'x'.repeat(size)}`, revision: 'rev' } })
    const lost = await replaced(() => f.call('p-lead', 'inspect_task', { id }))
    assert.equal(lost.isError, true)
    assert.match((await f.call('p-lead', 'inspect_task', { more: true })).text, /Nothing is left/)
    if (size === 50) assert.match((await replaced(decide)).text, /You have not opened the review/)
    assert.match((await decide()).text, /have not (opened|read all of) the review/)
  }
  Object.assign(tasks.get(id), { review: undefined })

  f.hub.send(swarm.id, 'user', 'Lead', 'Stop, do not merge.')
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  const reads = () => f.hub.snapshot().messages!.map(m => m.deliveries!['p-lead']).map(d => [d.state, d.read !== undefined])
  assert.match((await replaced(decide)).text, /do not merge[\s\S]*loses data/)
  assert.deepEqual(reads(), [['queued', false], ['queued', false]])
  const quality = () => f.call('p-lead', 'update_quality', { expected_version: 0, reason: 'r', revision: 'rev',
    criteria: [{ id: 'a', requirement: 'r', status: 'verified', evidence: 'seen', revision: 'rev' }] })
  assert.match((await replaced(quality)).text, /do not merge/)
  assert.deepEqual(reads(), [['queued', false], ['queued', false]])
  assert.match((await decide()).text, /do not merge[\s\S]*loses data/)
  assert.deepEqual(reads(), [['read', true], ['read', true]])
})

test('a repeat that the Lead has forgotten does not go along with the one it reads again', async t => {
  for (const summary of [false, true]) {
    let tokens = 120_000
    const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
    f.start()
    f.tick()
    const id = await f.task()
    f.status.set('p-lead', 'working')
    const blocked = () => f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: `REVIEW: tests still fail\n${'x'.repeat(1500)}` })
    await blocked()
    await f.call('p-lead', 'read_messages', { ids: [1] })
    // Among many blockers it reaches the Lead as one line.
    if (summary) for (let i = 0; i < 20; i++) await f.call('p-nova', 'send_message', { to: 'Lead', text: `BLOCKED: part ${i}\n${'y'.repeat(1500)}` })
    await blocked()
    const again = f.hub.snapshot().messages!.at(-1)!.seq!
    if (summary) {
      f.status.set('p-lead', 'idle')
      f.tick()
      f.tick()
      f.status.set('p-lead', 'working')
      assert.equal(f.hub.snapshot().messages!.at(-1)!.deliveries!['p-lead'].gist, true)
    } else await f.call('p-lead', 'read_messages', { ids: [again] })
    tokens = 12_000
    f.tick()
    await f.call('p-lead', 'read_messages', { ids: [1] })
    assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, new RegExp(`^Settled: #1\\..*Still open: .*#${again}`, 's'))
    assert.match((await f.accept(id)).text, new RegExp(`#${again} From Atlas|Not shown here for lack of room: .*\\b${again}\\.`))
  }
})

for (const then of ['works on', 'ends its turn', 'answers something else']) test(`a summary that the Lead forgot stays forgotten when it ${then}`, async t => {
  let tokens = 120_000, record: TurnRecord | undefined
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined, turnRecord: pane => pane === 'p-lead' ? record : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  const say = () => f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: `REVIEW: tests still fail\n${'x'.repeat(1500)}` })
  await say()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  for (let i = 0; i < 20; i++) await f.call('p-nova', 'send_message', { to: 'Lead', text: `BLOCKED: part ${i}\n${'y'.repeat(1500)}` })
  await say()
  f.status.set('p-lead', 'idle')
  f.tick()
  f.tick()
  const last = () => f.hub.snapshot().messages!.find(m => m.seq === 22)!
  assert.equal(last().deliveries!['p-lead'].gist, true)
  record = { startedAt: f.now(), prompt: f.typed.at(-1)!.text, open: true }
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.tick()
  tokens = 12_000
  f.tick()
  f.tick()
  if (then === 'ends its turn') {
    record = { ...record, open: false, endedAt: f.now(), answer: 'OK' }
    f.status.set('p-lead', 'idle')
    f.tick()
    f.tick()
    assert.equal(last().deliveries!['p-lead'].state, 'ended')
  }
  if (then === 'answers something else') {
    await f.call('p-lead', 'send_message', { to: 'Atlas', text: 'DONE: unrelated' })
    assert.equal(last().deliveries!['p-lead'].state, 'answered')
  }
  await f.call('p-lead', 'read_messages', { ids: [1] })
  await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })
  assert.equal(last().resolved, undefined)
})

test('a summary whose Enter follows a compaction is known to the conversation after it', async t => {
  let tokens = 120_000, enter: OnSubmit | undefined
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  const say = () => f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: `REVIEW: tests still fail\n${'x'.repeat(1500)}` })
  await say()
  await f.call('p-lead', 'read_messages', { ids: [1] })
  for (let i = 0; i < 20; i++) await f.call('p-nova', 'send_message', { to: 'Lead', text: `BLOCKED: part ${i}\n${'y'.repeat(1500)}` })
  await say()
  f.setSubmit((_text, done) => { enter = done })
  f.status.set('p-lead', 'idle')
  f.tick()
  tokens = 12_000
  f.tick()
  enter!(true)
  await f.call('p-lead', 'read_messages', { ids: [1] })
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /^Settled: #1, #22\./)
})

test('a receipt that the user confirms afterwards counts for the conversation it was typed into', async t => {
  let startedAt = 1
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => false })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  f.setSubmit(() => undefined)
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  f.tick()
  const m = () => f.hub.snapshot().messages![0]
  startedAt = 2
  f.tick()
  f.tick()
  assert.equal(m().deliveries!['p-lead'].state, 'unknown')
  f.hub.settle(swarm.id, m().id, 'p-lead', true)
  f.status.set('p-lead', 'working')
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /loses data|[Nn]ot read/)
  assert.equal(m().resolved, undefined)
})

for (const step of [1500, -1501, -3_600_000]) test(`a fresh CLI does not know what was typed into the last one when the clock moves by ${step} ms`, async t => {
  let startedAt = 1
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => false })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  f.setSubmit(() => undefined)
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  f.tick()
  const m = () => f.hub.snapshot().messages![0]
  startedAt = 2
  f.tick(step)
  f.tick(0)
  assert.equal(m().deliveries!['p-lead'].state, 'unknown')
  f.hub.settle(swarm.id, m().id, 'p-lead', true)
  f.status.set('p-lead', 'working')
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /Not read in full yet: 1/)
  assert.match((await f.accept(id)).text, /loses data/)
})

for (const lost of ['its CLI was replaced', 'its CLI was replaced and nothing is known about the new one', 'it was compacted']) test(`a decision right after the Lead forgot because ${lost} does not wait for the next check`, async t => {
  let startedAt = 1, tokens = 120_000
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => lost.includes('nothing') ? undefined : false, context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  f.tick()
  f.status.set('p-lead', 'working')
  f.tick()
  if (lost.startsWith('its')) startedAt = 2
  else tokens = 12_000
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /Not read in full yet: 1/)
  assert.match((await f.accept(id)).text, /loses data/)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /^Settled: #1/)
  f.tick()
  assert.equal((await f.accept(id)).ok, true)
})

for (const lost of ['its CLI was replaced', 'it was compacted']) test(`a decision that waits for checks is not made any more when the Lead forgets meanwhile because ${lost}`, async t => {
  let startedAt = 1, tokens = 120_000
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => false, context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'DONE: only on old data' })
  f.tick()
  f.status.set('p-lead', 'working')
  f.tick()
  f.setVerify(async () => {
    if (lost.startsWith('its')) startedAt = 2
    else tokens = 12_000
  })
  assert.match((await f.accept(id)).text, /#1 from Atlas|only on old data/)
  assert.equal(f.hub.tasksOf(f.hub.snapshot().swarms[0].id)[0].status, 'awaiting_lead')
  f.setVerify(async () => undefined)
  assert.match((await f.accept(id)).text, /only on old data/)
  assert.equal((await f.accept(id)).ok, true)
})

test('the size of the last conversation does not make a fresh CLI forget what it has read', async t => {
  let startedAt = 1, reading: { tokens: number; at: number } | undefined = { tokens: 120_000, at: 1 }
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => false, context: pane => pane === 'p-lead' ? reading : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  startedAt = 2
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'QUESTION: which one?' })
  assert.match((await f.call('p-lead', 'read_messages', { ids: [1] })).text, /which one/)
  f.tick()
  reading = { tokens: 11_000, at: 2 }
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /^Settled: #1/)
})

test('a fresh CLI does not know what the last one got in silence, also when the user says that it arrived', async t => {
  let startedAt = 1
  const f = team(t, { info: () => ({ startedAt }) as never, resumed: () => false })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  const m = () => f.hub.snapshot().messages![0], state = () => m().deliveries!['p-lead'].state
  for (let i = 0; i < 100 && state() !== 'silent'; i++) f.tick(10_000)
  assert.equal(state(), 'silent')
  startedAt = 2
  f.tick()
  f.tick()
  f.hub.settle(swarm.id, m().id, 'p-lead', true)
  f.status.set('p-lead', 'working')
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /Not read in full yet: 1/)
})

for (const delivered of [false, true]) test(`a fresh CLI after a restart with the clock set back does not know what was ${delivered ? 'delivered' : 'typed'} before`, async t => {
  let startedAt = 1
  const f = team(t, { info: pane => ({ agent: members.find(m => m.paneId === pane)!.agent, cwd: f.dir, startedAt }), resumed: () => false })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  if (!delivered) f.setSubmit(() => undefined)
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  f.tick()
  f.reopen()
  startedAt = 2
  f.tick(-3_600_000)
  f.hub.resume(swarm.id)
  f.tick(0)
  const m = () => f.hub.snapshot().messages.find(x => x.seq === 1)!
  if (!delivered) f.hub.settle(swarm.id, m().id, 'p-lead', true)
  f.status.set('p-lead', 'working')
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /Not read in full yet: 1/)
  assert.match((await f.accept(id)).text, /loses data/)
})

test('a transcript from before a compaction does not bring a message back when the clock was set back', async t => {
  let tokens = 120_000, record: TurnRecord | undefined
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: f.now() } : undefined, turnRecord: pane => pane === 'p-lead' ? record : undefined })
  f.start()
  f.tick()
  const id = await f.task()
  f.setSubmit(() => undefined)
  await f.call('p-atlas', 'send_message', { to: 'Lead', task: id, text: 'BLOCKED: loses data' })
  f.tick()
  const typed = f.now()
  tokens = 12_000
  f.tick()
  f.tick(-3_600_000)
  record = { startedAt: typed + 1, prompt: f.typed.at(-1)!.text, open: true }
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.tick(1)
  f.tick(1)
  assert.match(f.hub.snapshot().messages[0].deliveries!['p-lead'].state, /^(sent|working)$/)
  assert.match((await f.call('p-lead', 'resolve_messages', { ids: [1], outcome: 'fixed', reason: 'Fixed.' })).text, /Not read in full yet: 1/)
})

// What a CLI does with a tool answer: Claude Code keeps 5,000 characters from each end of an error, Codex about 40,000 bytes of any answer.
const arrives = (r: { text: string; isError?: boolean }): string => r.isError && r.text.length > 10_000 ? r.text.slice(0, 5000) + r.text.slice(-5000)
  : Buffer.byteLength(r.text) > 40_000 ? r.text.slice(0, 10_000) + r.text.slice(-10_000) : r.text

test('only a text that reaches the Lead whole counts as read, whichever tool carries it', async t => {
  for (const letter of ['x', 'ạ', '漢']) {
    const f = team(t)
    f.start()
    const id = await f.task()
    f.status.set('p-lead', 'working')
    const last = (n: number): string => `Condition ${n} of ${id}.`
    for (let i = 1; i <= 90; i++) await f.call('p-atlas', 'send_message', { to: 'Lead', text: `RESULT: ${id}\n${letter.repeat(1900)}\n${last(i)}` })
    const got = new Set<number>()
    const take = (r: { text: string; isError?: boolean }): void => {
      const text = arrives(r)
      for (let i = 1; i <= 90; i++) if (text.includes(`${letter.repeat(1900)}\n${last(i)}`)) got.add(i)
      const read = f.hub.snapshot().messages!.filter(m => m.deliveries!['p-lead'].read !== undefined).map(m => m.seq!)
      assert.deepEqual(read.filter(n => !got.has(n)), [], 'counted as read without having arrived')
    }
    take(await f.accept(id))
    take(await f.call('p-lead', 'read_messages', { limit: 60 }))
    let calls = 0
    for (let answer = await f.accept(id); !answer.ok; answer = await f.accept(id)) {
      take(answer)
      const list = /Not shown here[^:]*: ([^.]*)\./.exec(answer.text)
      if (list) take(await f.call('p-lead', 'read_messages', { ids: list[1].match(/\d+/g)!.map(Number) }))
      assert.ok(++calls < 40, 'never ends')
    }
    assert.equal(got.size, 90, letter)
  }
})

test('a member that reads a long backlog is told what was left out, and that stays queued', async t => {
  const f = team(t)
  f.start()
  f.status.set('p-nova', 'working')
  for (let i = 1; i <= 60; i++) await f.call(i % 2 ? 'p-atlas' : 'p-lead', 'send_message', { to: 'Nova', text: `DONE: part ${i}\n${'y'.repeat(1900)}` })
  const recent = await f.call('p-nova', 'read_messages', { limit: 60 })
  assert.ok(Buffer.byteLength(recent.text) <= 40_000)
  assert.match(recent.text, /^Not shown for lack of room: 1, 2, .*read_messages/)
  assert.match(recent.text, /part 60\n/)
  const queued = f.hub.snapshot().messages!.filter(m => m.deliveries!['p-nova'].state === 'queued').map(m => m.seq!)
  assert.ok(queued.length > 30 && queued.every(n => !recent.text.includes(`part ${n}\n`)))
  const chosen = await f.call('p-nova', 'read_messages', { ids: queued })
  assert.match(chosen.text, /part 1\n/)
  assert.ok(f.hub.snapshot().messages!.filter(m => m.deliveries!['p-nova'].state === 'queued').length < queued.length)
})

test('cancelling again through the tool saves a cancellation the disk refused', async t => {
  let refuse = false
  const seen: string[][] = []
  const f = team(t, { checkpoint: d => { if (refuse) throw new Error('EBUSY'); seen.push(d.tasks!.map(x => x.status)) } })
  f.start()
  for (const args of [{ ids: ['Parser rewrite'] }, { all_queued: true }]) {
    const made = await f.call('p-lead', 'create_tasks', { tasks: [{ title: 'Parser rewrite', spec: 'x', assignee: 'Atlas' }] })
    const id = /t[0-9a-f]{8}/.exec(made.text)![0]
    refuse = true
    assert.match((await f.call('p-lead', 'cancel_tasks', { ids: [id] })).text, /not saved[\s\S]*EBUSY/)
    refuse = false
    assert.match((await f.call('p-lead', 'cancel_tasks', 'ids' in args ? { ids: [id] } : args)).text, /^Cancelled/)
    assert.equal(seen.at(-1)!.at(-1), 'cancelled')
    assert.match((await f.call('p-lead', 'cancel_tasks', { all_queued: true })).text, /No queued/)
  }
})

// The mission

const stage = (f: ReturnType<typeof team>): string | undefined => f.lead().mission?.stage

test('the mission is shown as not typed, typed without a confirmed Enter, sent, and then no more', t => {
  let composer: ComposerState = { kind: 'draft', text: 'my own words' }
  let record: TurnRecord | undefined
  const f = team(t, { composer: pane => pane === 'p-lead' ? composer : { kind: 'empty' }, turnRecord: () => record })
  let done!: OnSubmit
  f.setSubmit((_text, d) => { done = d })
  f.start()
  assert.deepEqual([stage(f), f.typed.length], ['not_pasted', 0])
  assert.match(f.lead().mission!.text, /^Input contains a draft\..*follows by itself/)
  composer = { kind: 'dialog' }
  f.tick()
  assert.match(f.lead().mission!.text, /^Waiting for input in the terminal/)
  composer = { kind: 'empty', busy: true }
  f.tick()
  assert.match(f.lead().mission!.text, /still shows a running turn/)
  assert.equal(f.lead().hold!.kind, 'busy')
  composer = { kind: 'unknown' }
  f.tick()
  assert.match(f.lead().mission!.text, /^Cannot read the input box/)
  assert.equal(f.typed.length, 0)
  composer = { kind: 'empty' }
  f.tick()
  assert.deepEqual([stage(f), f.typed.length, f.lead().hold], ['pasted', 1, undefined])
  done(false, 'in_input')
  assert.match(f.lead().mission!.text, /Enter was not confirmed/)
  f.tick(120_000)
  assert.equal(f.typed.length, 1, 'never typed twice')
  done(true, 'manual')
  assert.equal(stage(f), 'sent')
  record = { startedAt: 1, prompt: 'an old turn', open: false }
  f.status.set('p-lead', 'working')
  f.tick()
  assert.equal(stage(f), 'sent', 'moving output is no proof when the transcript is there')
  f.tick(300_000)
  assert.match(f.lead().mission!.text, /shows no turn for it/)
  record = { startedAt: f.now(), prompt: f.typed[0].text.slice(0, 400), open: true }
  f.tick()
  assert.deepEqual([f.lead().mission, f.lead().warning, f.typed.length], [undefined, undefined, 1])
})

test('the transcript confirms a mission whose Enter the screen never showed', t => {
  let record: TurnRecord | undefined
  const confirmed: string[] = []
  const f = team(t, { turnRecord: pane => pane === 'p-lead' ? record : undefined, confirmPrompt: (_pane, mark) => { confirmed.push(mark) } })
  f.setSubmit((_text, done) => done(false, 'in_input'))
  f.start()
  record = { startedAt: f.now(), prompt: 'something the user typed', open: true }
  f.tick()
  assert.equal(stage(f), 'pasted')
  record = { startedAt: f.now(), prompt: f.typed[0].text.slice(0, 400), open: true }
  f.tick()
  assert.deepEqual([stage(f), f.lead().hold, f.typed.length, confirmed.length], [undefined, undefined, 1, 1])
  assert.ok(f.typed[0].text.startsWith(confirmed[0]))
})

test('a cleared or unconfirmed mission is typed again only with the next message', async t => {
  for (const outcome of ['cleared', 'edited', 'process_gone'] as const) {
    const f = team(t)
    f.setSubmit((_text, done) => done(false, outcome))
    const swarm = f.start()
    assert.equal(stage(f), outcome === 'cleared' ? 'not_pasted' : 'pasted')
    assert.match(f.lead().mission!.text, /goes along with your next message to Lead/)
    f.setSubmit((_text, done) => done(true))
    f.tick(600_000)
    assert.equal(f.typed.length, 1, outcome)
    f.hub.send(swarm.id, 'user', 'Lead', 'Go on, please.')
    f.tick()
    assert.equal(f.typed.length, 2)
    assert.match(f.typed[1].text, /MISSION:\nBuild it[\s\S]*Go on, please\./)
    assert.equal(stage(f), 'sent')
    await f.call('p-lead', 'read_messages')
    assert.equal(stage(f), undefined, 'the Lead uses its tools')
    f.tick(600_000)
    assert.equal(f.typed.length, 2)
  }
})

test('a mission in doubt waits for the next message also when a new CLI has taken the place of the one that ended', async t => {
  let startedAt = 1
  const f = team(t, { resumed: () => false, info: pane => ({ agent: pane === 'p-lead' ? 'claude' : 'codex', cwd: 'D:/x', startedAt: pane === 'p-lead' ? startedAt : 1 }) })
  f.setSubmit((_text, done) => done(false, 'process_gone'))
  const swarm = f.start()
  assert.equal(stage(f), 'pasted')
  f.setSubmit((_text, done) => done(true))
  startedAt = 2
  for (let i = 0; i < 5; i++) f.tick(200_000)
  assert.equal(f.typed.length, 1, 'the new CLI got the mission by itself')
  assert.equal(stage(f), 'pasted')
  assert.match(f.lead().mission!.text, /goes along with your next message to Lead/)
  f.hub.send(swarm.id, 'user', 'Lead', 'Go on, please.')
  f.tick()
  f.tick(600_000)
  assert.equal(f.typed.length, 2)
  assert.match(f.typed[1].text, /MISSION:\nBuild it[\s\S]*Go on, please\./)
  assert.equal(stage(f), 'sent')
})

test('a mission in doubt names the messages that were typed with it, and only those', t => {
  const f = team(t)
  f.setSubmit((_text, done) => done(false, 'in_input'))
  f.status.set('p-lead', 'starting')
  const swarm = f.start()
  const with_ = f.hub.send(swarm.id, 'user', 'Lead', 'Begin with the parser')
  assert.deepEqual([stage(f), f.lead().mission!.messageIds], ['not_pasted', undefined])
  f.status.set('p-lead', 'idle')
  f.tick()
  const later = f.hub.send(swarm.id, 'user', 'Lead', 'And then the layout')
  f.tick()
  assert.equal(f.typed.length, 1)
  assert.deepEqual([stage(f), f.lead().mission!.messageIds], ['pasted', [with_.id]])
  assert.equal(f.hub.snapshot().messages!.find(m => m.id === later.id)!.deliveries!['p-lead'].state, 'queued')
})

test('nothing that may have reached the terminal is offered for sending again', async t => {
  const reasons: string[] = []
  const note = (f: ReturnType<typeof team>): void => {
    const lead = f.lead()
    for (const text of [lead.mission?.text, lead.hold?.text, ...f.hub.snapshot().messages!.map(m => m.deliveries?.['p-lead']?.reason)]) if (text) reasons.push(text)
  }
  for (const how of ['silent', 'throws', 'process_gone', 'restart'] as const) {
    let startedAt = 1
    const f = team(t, { info: pane => ({ agent: pane === 'p-lead' ? 'claude' : 'codex', cwd: 'D:/x', startedAt: pane === 'p-lead' ? startedAt : 1 }) })
    const act = (_text: string, done: OnSubmit): void => {
      if (how === 'throws') throw new Error('EPIPE')
      if (how === 'process_gone') done(false, how)
    }
    f.setSubmit(act)
    const swarm = f.start()
    f.hub.send(swarm.id, 'user', 'Lead', 'Hello')
    for (let i = 0; i < 4; i++) {
      f.tick(100_000)
      note(f)
      if (how === 'restart' && i === 1) startedAt = 2
    }
    assert.ok(f.lead().mission?.stage === 'pasted' || f.typed.length > 1, how)
  }
  assert.ok(reasons.length > 8)
  assert.deepEqual(reasons.filter(text => /resend|send(?:ing)? (?:it )?again/i.test(text)), [])
})

test('a conversation the CLI compacted is still a forgotten one after a crash right behind it', async t => {
  let tokens = 90_000
  // The delayed save never comes: the app is killed first.
  const f = team(t, { context: pane => pane === 'p-lead' ? { tokens, at: 1 } : undefined, save: () => undefined, resumed: () => true })
  const swarm = f.start()
  f.tick()
  const id = await f.task()
  f.status.set('p-lead', 'working')
  await f.call('p-atlas', 'send_message', { to: 'Lead', text: long('BLOCKED', `Do not accept ${id} yet.`) })
  f.tick()
  await f.call('p-lead', 'read_messages', { ids: [f.hub.snapshot().messages.at(-1)!.seq] })
  assert.ok(f.hub.snapshot().messages[0].deliveries!['p-lead'].read, 'reading is saved at once')
  tokens = 20_000
  f.tick()
  f.reopen()
  f.status.set('p-lead', 'idle')
  f.hub.resume(swarm.id)
  const answer = await f.accept(id)
  assert.equal(answer.ok, false)
  assert.ok(answer.text.includes(`Do not accept ${id} yet.`), answer.text.slice(0, 300))
})
