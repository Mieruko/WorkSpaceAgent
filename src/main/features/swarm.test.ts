import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { copySession } from './accounts-sessions'
import { TurnReads, UsageTracker, applyLine, newUsageState } from './usage'
import { swarmStore } from './swarm-store'
import { fileArchive } from './swarm-archive'
import type { AgentStatus } from '../../shared/types'
import type { SwarmEvent, SwarmMember, SwarmSnapshot } from '../../shared/features/swarm'
import { emptyTotals, type PaneUsage } from '../../shared/features/usage'
import { SwarmHub, buildBriefing, compactCommand, isAcknowledgement, lastAnswer, recipientList, type SwarmTiming, type SwarmDeps } from './swarm'
import { swarmToolHandler, SWARM_TOOLS } from './swarm-tools'
import type { OnSubmit, PromptOutcome, TurnRecord } from './prompt-evidence'
import type { MainContext } from '../context'

const RULE = '─'.repeat(100)
const CLAUDE_READY = ['welcome', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n')
const CODEX_READY = ['• hi', '› Ask Codex to do anything', '  ? for shortcuts'].join('\n')

function fixture(initial?: Partial<SwarmSnapshot>, timing?: Partial<SwarmTiming>, overrides: Partial<SwarmDeps> = {}) {
  const status = new Map<string, AgentStatus>()
  const typed: Array<{ id: string; text: string }> = []
  const events: SwarmEvent[] = []
  const notes: string[] = []
  const screenOverride = new Map<string, string>()
  const memorized: string[] = []
  const contexts = new Map<string, { tokens: number; at: number }>()
  const usages = new Map<string, PaneUsage>()
  const restarts: string[] = []
  let saved: SwarmSnapshot | null = null
  let clock = 1_000_000
  const hub = new SwarmHub(
    {
      status: (id) => status.get(id),
      sendPrompt: (id, text, cb) => { typed.push({ id, text }); cb?.(true) },
      write: () => undefined,
      restart: (id) => { restarts.push(id); status.set(id, 'starting'); return true },
      screen: (id) => screenOverride.get(id) ?? (id === 'p-atlas' ? CODEX_READY : CLAUDE_READY),
      memorize: (e) => memorized.push(`${e.member.name}: ${e.result}`),
      context: (id) => contexts.get(id),
      usage: (id) => usages.get(id),
      lastOutputAt: () => clock,
      emit: (e) => events.push(e),
      save: (d) => (saved = d),
      notify: (title, body) => notes.push(`${title}: ${body}`),
      now: () => clock,
      timing: { settleMs: 1000, coalesceMs: 0, ...timing },
      ...overrides
    },
    initial
  )
  const members: SwarmMember[] = [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
    { paneId: 'p-atlas', name: 'Atlas', role: 'builder', agent: 'codex' },
    { paneId: 'p-nova', name: 'Nova', role: 'reviewer', agent: 'claude' }
  ]
  for (const m of members) status.set(m.paneId, 'idle')
  const start = () => hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members })
  /** Moves past the settle window and delivers again. */
  const tick = (ms = 1500) => {
    clock += ms
    hub.pump()
  }
  return { hub, status, typed, events, notes, screenOverride, memorized, contexts, usages, restarts, start, tick, saved: () => saved, now: () => clock }
}

test('starts with the Lead alone and reports direct work without prompting teammates', () => {
  const f = fixture()
  const swarm = f.start()
  assert.deepEqual(f.typed.map((t) => t.id), ['p-lead'])
  const lead = f.typed[0].text
  assert.match(lead, /Build it/)
  assert.match(lead, /Atlas \(builder, codex\)/)
  assert.match(lead, /Own the whole request by default/)
  assert.match(lead, /Start the mission now/)
  assert.ok(lead.includes(swarm.boardSlug))
  f.hub.send(swarm.id, 'Lead', 'user', 'Fixed the label and checked the result.')
  f.tick()
  assert.deepEqual(f.typed.map((t) => t.id), ['p-lead'])
  assert.deepEqual(f.restarts, [])
  assert.equal(f.hub.snapshot().tasks!.length, 0)
})

test('registers the mission before Codex starts and only the Lead receives a native first turn', async () => {
  const f = fixture()
  f.status.clear()
  const members: SwarmMember[] = [
    { paneId: 'p-atlas', name: 'Lead', role: 'coordinator', agent: 'codex' },
    { paneId: 'p-echo', name: 'Echo', role: 'builder', agent: 'codex' }
  ]
  const mission = 'A long mission. '.repeat(60) + 'Last requirement.'
  const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission, members })
  assert.throws(() => f.hub.launchPane('p-atlas', () => { throw new Error('spawn failed') }))
  f.hub.launchPane('p-atlas', (prompt) => assert.ok(prompt?.includes(swarm.id)))
  f.hub.launchPane('p-echo', (prompt) => assert.equal(prompt, undefined))
  f.status.set('p-atlas', 'idle')
  f.tick()
  assert.equal(f.typed.length, 0)
  const handler = swarmToolHandler(() => f.hub)
  const full = await handler({} as MainContext, 'p-atlas', 'list_team', { includeBriefing: true })
  assert.ok(full?.text.includes(mission))
})

test('a Codex Lead waits for the composer and starts once when its narrow pane becomes ready', () => {
  const f = fixture()
  const paneId = 'p-atlas'
  f.screenOverride.set(paneId, 'PowerShell 7.5.4\nPS D:\\PP2D> ')
  f.hub.start({ workspaceId: 'w', root: 'D:/PP2D', mission: 'Build it', members: [
    { paneId, name: 'Lead', role: 'coordinator', agent: 'codex' }
  ] })
  f.tick(46_000)
  assert.equal(f.typed.length, 0)
  assert.match(f.hub.memberStates()[0].warning?.text ?? '', /waiting for the Lead terminal/)

  f.screenOverride.set(paneId, ['› Ask Codex to do anything', '  GPT-6.2-Astra xhigh fast · D:\\PP2D', '  ← for agents'].join('\n'))
  f.tick()
  f.tick()
  assert.equal(f.typed.length, 1)
  assert.match(f.typed[0].text, /Start the mission now/)
  assert.equal(f.hub.memberStates()[0].warning, undefined)
})

test('reports a cancelled mission submission until a matching manual Enter', () => {
  let receipt!: OnSubmit
  const f = fixture(undefined, undefined, { sendPrompt: (_id, _text, onSubmit) => { receipt = onSubmit!; receipt(false) } })
  f.start()
  assert.match(f.hub.memberStates()[0].warning?.text ?? '', /could not submit the mission/)
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  assert.ok(f.hub.memberStates()[0].warning)
  receipt(true, 'manual')
  assert.equal(f.hub.memberStates()[0].warning, undefined)
})

test('approval-rejected coordination is surfaced as a member warning while preserving real activity and task state', () => {
  let issue: { at: number; tools: string[] } | undefined
  const f = fixture(undefined, undefined, { toolApprovalIssue: (id) => id === 'p-lead' ? issue : undefined })
  f.start()
  f.tick()
  f.status.set('p-lead', 'working')
  issue = { at: f.now(), tools: ['create_tasks', 'send_message', 'update_quality'] }
  f.hub.pump()
  const lead = f.hub.memberStates().find((m) => m.name === 'Lead')!
  assert.equal(lead.activity, 'working', 'Lead may still be doing direct work; do not invent an approval dialog')
  assert.match(lead.warning!.text, /Permission rejection during swarm calls: create_tasks, send_message, update_quality/)
  assert.equal(f.hub.memberStates().find((m) => m.name === 'Atlas')!.warning, undefined)
  assert.equal(f.hub.snapshot().tasks!.length, 0, 'permission failure must not invent a dispatched/failed task')
  assert.ok(f.events.some((e) => e.type === 'member' && e.state.name === 'Lead' && e.state.warning))
  issue = { at: 0, tools: ['create_tasks'] }
  f.hub.pump()
  assert.equal(f.hub.memberStates().find((m) => m.name === 'Lead')!.warning, undefined, 'old transcript failure does not apply to a fresh launch')
  assert.ok(f.events.some((e) => e.type === 'member' && e.state.name === 'Lead' && !e.state.warning))
})

test('resumed Codex Lead reassesses old approval blockers without losing its session or duplicating assignments', () => {
  const f = fixture()
  const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members: [
    { paneId: 'p-atlas', name: 'Lead', role: 'coordinator', agent: 'codex' }
  ] })
  const g = fixture(structuredClone(f.hub.snapshot()), undefined, { resumed: () => true })
  g.hub.resume(swarm.id)
  const notice = g.typed.find((p) => p.id === 'p-atlas')!.text
  assert.match(notice, /session was resumed/)
  assert.match(notice, /new CLI launch configures per-tool approval/)
  assert.match(notice, /previous process does not prove this launch is still blocked/)
  assert.match(notice, /Preserve existing work and avoid duplicate assignments/)
  assert.match(notice, /Own the whole request by default/)
  assert.deepEqual(g.restarts, [], 'resuming the app session must not clear the Lead conversation')
})

test('keeps per-member model choices in the roster and persisted history', () => {
  const f = fixture()
  const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members: [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude', model: ' claude-sonnet-5-5 ', reasoningEffort: 'low', speed: 'normal' },
    { paneId: 'p-atlas', name: 'Atlas', role: 'builder', agent: 'codex', model: 'gpt-6.1-sol', modelLabel: 'GPT-6.1 Sol', reasoningEffort: 'high', speed: 'fast' },
    { paneId: 'p-nova', name: 'Nova', role: 'reviewer', agent: 'claude', model: '' }
  ] })
  assert.deepEqual(swarm.members.map((m) => m.model), ['claude-sonnet-5-5', 'gpt-6.1-sol', ''])
  assert.equal(swarm.members[1].modelLabel, 'GPT-6.1 Sol')
  assert.deepEqual(swarm.members.map((m) => [m.reasoningEffort, m.speed]), [['low', 'normal'], ['high', 'fast'], [undefined, undefined]])
  assert.match(f.typed[0].text, /Atlas \(builder, codex\) \[model: gpt-6\.1-sol\]/)
  const restored = fixture(f.saved()!).hub.snapshot().swarms[0]
  assert.deepEqual(restored.members, swarm.members)
  assert.equal(restored.status, 'stopped')
})

test('a teammate receives their briefing and first request in one prompt when ready', () => {
  const f = fixture()
  f.status.set('p-nova', 'starting')
  const swarm = f.start()
  const prompts = () => f.typed.filter((t) => t.id === 'p-nova').map((t) => t.text)
  const message = f.hub.send(swarm.id, 'Lead', 'Nova', 'Review the login change.')
  assert.deepEqual(prompts(), [])
  assert.equal(message.status, 'queued')
  f.screenOverride.set('p-nova', 'Do you trust this folder?')
  f.status.set('p-nova', 'idle')
  f.tick(60_000)
  assert.deepEqual(prompts(), [])
  f.screenOverride.delete('p-nova')
  f.status.set('p-nova', 'idle')
  f.hub.onStatus('p-nova', 'idle')
  assert.equal(prompts().length, 1)
  assert.match(prompts()[0], /\[Swarm message #\d+ from Lead \(coordinator\) to you · [a-f0-9]{6}\]\nYou are "Nova", the Reviewer[\s\S]*Review the login change\./)
  assert.equal(message.status, 'delivered')
  f.status.set('p-nova', 'working'); f.tick()
  f.status.set('p-nova', 'idle'); f.tick()
  f.hub.send(swarm.id, 'Lead', 'Nova', 'Check the refreshed diff.')
  assert.equal(prompts().length, 2)
  assert.match(prompts()[1], /^\[Swarm message.*\]\nCheck the refreshed diff\./)
  assert.deepEqual(f.typed.map((t) => t.id), ['p-lead', 'p-nova', 'p-nova'])
})

test('queues while the recipient works and delivers when it is idle', () => {
  const f = fixture()
  f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  const msg = f.hub.send(f.hub.snapshot().swarms[0].id, 'Lead', 'Atlas', 'do the parser')
  assert.equal(msg.delivered, false)
  f.tick()
  assert.equal(f.typed.length, 1)
  f.status.set('p-atlas', 'idle')
  f.hub.onStatus('p-atlas', 'idle')
  assert.equal(f.typed.length, 2)
  assert.match(f.typed[1].text, /\[Swarm message #\d+ from Lead \(coordinator\) to you · [a-f0-9]{6}\][\s\S]*do the parser/)
  assert.equal(f.hub.snapshot().messages[0].delivered, true)
})

test('does not deliver to a pane waiting on a dialog and batches queued messages', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.status.set('p-nova', 'waiting')
  f.hub.send(swarm.id, 'Lead', 'Nova', 'one')
  f.hub.send(swarm.id, 'Atlas', 'Nova', 'two')
  f.tick()
  assert.equal(f.typed.length, 1)
  f.status.set('p-nova', 'idle')
  f.hub.onStatus('p-nova', 'idle')
  assert.equal(f.typed.length, 2)
  assert.match(f.typed[1].text, /\[2 swarm messages to you, #\d+ to #\d+ · [a-f0-9]{6}\][\s\S]*one[\s\S]*two/)
})

test('"all" fans out to every other member', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  const msg = f.hub.send(swarm.id, 'Lead', 'all', 'standup')
  const got = f.typed.slice(1).map((t) => t.id).sort()
  assert.deepEqual(got, ['p-atlas', 'p-nova'])
  assert.equal(f.hub.snapshot().messages.find((m) => m.id === msg.id)!.delivered, true)
})

test('messages to the user are logged, notified and never typed', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  const msg = f.hub.send(swarm.id, 'Lead', 'user', 'all done')
  assert.equal(msg.delivered, true)
  assert.equal(f.typed.length, 1)
  assert.deepEqual(f.notes, ['Lead → you: all done'])
  assert.ok(f.events.some((e) => e.type === 'message' && e.message.id === msg.id))
})

test('rejects unknown recipients, self messages and bad start input', () => {
  const f = fixture()
  const swarm = f.start()
  assert.throws(() => f.hub.send(swarm.id, 'Lead', 'Ghost', 'hi'), /Unknown recipient/)
  assert.throws(() => f.hub.send(swarm.id, 'Lead', 'Lead', 'hi'), /yourself/)
  assert.throws(() => f.hub.send(swarm.id, 'Lead', 'Atlas', '  '), /empty/)
  const m = { paneId: 'x', name: 'A', role: 'builder' as const, agent: 'claude' as const }
  assert.throws(() => f.hub.start({ workspaceId: 'w', root: 'r', mission: 'm', members: [m, { ...m, paneId: 'y' }] }), /unique/)
  assert.throws(() => f.hub.start({ workspaceId: 'w', root: 'r', mission: 'm', members: [{ ...m, agent: 'shell' as never }] }), /agent/)
})

test('coordinator alias and user messages are typed as from the user', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'Atlas', 'coordinator', 'question')
  assert.equal(f.typed[1].id, 'p-lead')
  f.tick()
  f.hub.send(swarm.id, 'user', 'Atlas', 'hello')
  assert.match(f.typed[2].text, /from the user to you/)
})

test('read_messages marks queued messages delivered so they are not typed again', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  f.hub.send(swarm.id, 'Lead', 'Atlas', 'task')
  const read = f.hub.read(swarm.id, 'Atlas')
  assert.equal(read.length, 1)
  f.status.set('p-atlas', 'idle')
  f.hub.onStatus('p-atlas', 'idle')
  assert.equal(f.typed.length, 1)
})

test('stops when every member pane has exited; remove only for stopped swarms', () => {
  const f = fixture()
  const swarm = f.start()
  assert.throws(() => f.hub.remove(swarm.id), /Stop the swarm/)
  f.hub.onStatus('p-lead', 'exited')
  f.hub.onStatus('p-atlas', 'exited')
  assert.equal(f.hub.getSwarm(swarm.id)!.status, 'running')
  f.hub.onStatus('p-nova', 'exited')
  assert.equal(f.hub.getSwarm(swarm.id)!.status, 'stopped')
  assert.equal(f.hub.findMember('p-lead'), undefined)
  assert.throws(() => f.hub.send(swarm.id, 'user', 'Lead', 'hi'), /not running/)
  f.hub.remove(swarm.id)
  assert.equal(f.hub.snapshot().swarms.length, 0)
})

test('loaded running swarms come back stopped, and only the last 500 messages are kept', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  for (let i = 0; i < 510; i++) f.hub.send(swarm.id, 'user', 'user', `n${i}`)
  const saved = f.saved()!
  assert.equal(saved.messages.length, 500)
  assert.equal(saved.swarms[0].status, 'running')
  const reloaded = new SwarmHub(
    {
      status: () => undefined, sendPrompt: () => undefined, write: () => undefined, restart: () => true, screen: () => '',
      lastOutputAt: () => 0, emit: () => undefined, save: () => undefined, notify: () => undefined
    },
    JSON.parse(JSON.stringify(saved))
  )
  assert.equal(reloaded.snapshot().swarms[0].status, 'stopped')
  assert.equal(reloaded.snapshot().messages.length, 500)
})


test('member states and message status follow the pane: queued → delivered → processing → answered', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  const lead = () => f.hub.snapshot().members.find((m) => m.name === 'Lead')!
  assert.equal(lead().activity, 'idle')
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.hub.send(swarm.id, 'user', 'Lead', 'status?')
  assert.equal(lead().pending, 1)
  assert.equal(lead().activity, 'working')
  const msg = () => f.hub.snapshot().messages.find((m) => m.text === 'status?')!
  assert.equal(msg().status, 'queued')
  f.status.set('p-lead', 'idle')
  f.hub.onStatus('p-lead', 'idle')
  assert.equal(msg().status, 'delivered')
  assert.equal(lead().pending, 0)
  assert.deepEqual([lead().current?.from, lead().current?.text], ['user', 'status?'])
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  assert.equal(msg().status, 'processing')
  f.status.set('p-lead', 'waiting')
  assert.equal(lead().activity, 'approval')
  f.hub.send(swarm.id, 'Lead', 'user', 'all good')
  assert.equal(msg().status, 'answered')
  assert.equal(lead().current, undefined)
  assert.ok(f.events.some((e) => e.type === 'member' && e.state.name === 'Lead' && e.state.activity === 'approval'))
})

test('a member that answers the user in plain text gets its last answer posted to the board', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Lead', 'is it done?')
  f.tick()
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.status.set('p-lead', 'idle')
  const screen = ['❯ is it done?', '', "● Yes, it's done. Tests pass.", '  Two files changed.', '', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n')
  f.screenOverride.set('p-lead', screen)
  f.tick()
  assert.equal(f.memorized.length, 0)
  f.tick()
  const reply = f.hub.snapshot().messages.find((m) => m.from === 'Lead' && m.to === 'user')
  assert.ok(reply, 'reply posted')
  assert.match(reply!.text, /^Yes, it's done\. Tests pass\.\nTwo files changed\./)
  assert.equal(f.hub.snapshot().messages.find((m) => m.text === 'is it done?')!.status, 'answered')
  assert.equal(f.memorized.length, 1)
})

test('no fallback post when the member already used send_message', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Lead', 'hello')
  f.tick()
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.hub.send(swarm.id, 'Lead', 'user', 'hi back')
  f.status.set('p-lead', 'idle')
  f.screenOverride.set('p-lead', ['● something else', RULE, '❯ ', RULE].join('\n'))
  f.tick()
  assert.equal(f.hub.snapshot().messages.filter((m) => m.from === 'Lead' && m.to === 'user').length, 1)
})

test('stop keeps terminals, marks members left, drops the queue and says so', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.status.set('p-lead', 'working')
  f.hub.send(swarm.id, 'user', 'Lead', 'queued one')
  f.hub.stop(swarm.id)
  const snap = f.hub.snapshot()
  assert.equal(snap.swarms[0].status, 'stopped')
  assert.ok(snap.members.every((m) => m.activity === 'left' && m.pending === 0))
  assert.ok(f.events.some((e) => e.type === 'member' && e.state.name === 'Lead' && e.state.activity === 'left'))
  f.status.set('p-lead', 'idle')
  f.tick()
  assert.equal(f.typed.filter((t) => /queued one/.test(t.text)).length, 0)
  assert.ok(f.notes.some((n) => /Swarm stopped/.test(n)))
})

test('fast reply: idle never seen as working, but the changed screen still gets its answer posted', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Lead', 'quick one?')
  f.tick()
  f.screenOverride.set('p-lead', ['❯ quick one?', '', '● Yes.', '', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n'))
  f.tick()
  assert.equal(f.hub.snapshot().messages.length, 1)
  f.tick()
  const reply = f.hub.snapshot().messages.find((m) => m.from === 'Lead' && m.to === 'user')
  assert.ok(reply)
  assert.match(reply!.text, /^Yes\./)
})

test('replying to a teammate does not suppress the fallback answer to the user', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Lead', 'status?')
  f.tick()
  f.status.set('p-lead', 'working')
  f.hub.onStatus('p-lead', 'working')
  f.hub.send(swarm.id, 'Lead', 'Atlas', 'please start')
  f.status.set('p-lead', 'idle')
  f.screenOverride.set('p-lead', ['● Delegated to Atlas; all on track.', RULE, '❯ ', RULE].join('\n'))
  f.tick()
  f.tick()
  const toUser = f.hub.snapshot().messages.filter((m) => m.from === 'Lead' && m.to === 'user')
  assert.equal(toUser.length, 1)
  assert.match(toUser[0].text, /Delegated to Atlas/)
})

test('lastAnswer keeps a whole Claude answer and drops the timer, recap and footer', () => {
  const screen = [
    '  Called workspace_agent (ctrl+o to expand)', '',
    "● Yes, it's done. Your screenshot was stale:", '  - app.py no longer has the section', '', '  Press Ctrl+F5.', '',
    '✻ Crunched for 17s · done 8:16 PM', '', '※ recap: the RAG UI work is finished.', '  (disable recaps in /config)', '',
    RULE, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
  ].join('\n')
  assert.equal(lastAnswer(screen), "Yes, it's done. Your screenshot was stale:\n- app.py no longer has the section\n\nPress Ctrl+F5.")
})

test('lastAnswer starts a Codex answer at its top-level bullet, not a nested one', () => {
  const screen = [
    '• Backend and tests are done.', '', '  • 50 questions: 94% right, 6% partly right.', '', '  • Report: eval/report_50.md.', '',
    '  Worked for 38m 33s • 7:38 PM', '', '› Ask Codex to do anything', '', '  GPT-6.1-Sol high · D:\RAG', '  ? for shortcuts'
  ].join('\n')
  assert.equal(lastAnswer(screen), 'Backend and tests are done.\n\n• 50 questions: 94% right, 6% partly right.\n\n• Report: eval/report_50.md.')
})

test('a frontend member is briefed to own the UI, and the coordinator routes UI work to it', () => {
  const members: SwarmMember[] = [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
    { paneId: 'p-pixel', name: 'Pixel', role: 'frontend', agent: 'claude' }
  ]
  const swarm = { id: 'abcd1234', workspaceId: 'w', root: 'D:/x', mission: 'm', members, status: 'running', createdAt: 0, boardSlug: 'swarm-abcd1234' } as unknown as Parameters<typeof buildBriefing>[0]
  const pixel = buildBriefing(swarm, members[1])
  assert.match(pixel, /Frontend/)
  assert.match(pixel, /You own the user interface/)
  assert.match(pixel, /Wait for the coordinator's assignment/)
  assert.match(buildBriefing(swarm, members[0]), /Honor named assignments/)
})

test('a swarm that was running when the app closed loads as interrupted; a stopped one does not', () => {
  const f = fixture()
  f.start()
  const snap = f.saved()!
  const stopped = { ...snap.swarms[0], id: 'other-id', status: 'stopped' as const }
  const g = fixture({ ...snap, swarms: [...snap.swarms, stopped] })
  const [a, b] = g.hub.snapshot().swarms
  assert.equal(a.status, 'stopped')
  assert.equal(a.interrupted, true)
  assert.equal(b.interrupted, undefined)
  assert.throws(() => g.hub.resume('other-id'), /interrupted/)
})

function interrupted(resumed: (id: string) => boolean) {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Atlas', 'do the thing')
  f.status.set('p-atlas', 'working')
  f.hub.send(swarm.id, 'Lead', 'Atlas', 'queued for atlas')
  const snap = JSON.parse(JSON.stringify(f.saved()!)) as SwarmSnapshot
  const typed: Array<{ id: string; text: string }> = []
  const status = new Map<string, AgentStatus>()
  const events: SwarmEvent[] = []
  let saved: SwarmSnapshot | null = null
  const hub = new SwarmHub(
    {
      status: (id) => status.get(id), sendPrompt: (id, text, cb) => { typed.push({ id, text }); cb?.(true) }, write: () => undefined, restart: () => true,
      screen: (id) => (id === 'p-atlas' ? CODEX_READY : CLAUDE_READY), lastOutputAt: () => 0, emit: (e) => events.push(e), save: (d) => (saved = d),
      notify: () => undefined, resumed, now: () => 5_000_000, timing: { settleMs: 1000, coalesceMs: 0 }
    },
    snap
  )
  return { hub, status, typed, events, id: swarm.id, saved: () => saved }
}

test('resume re-attaches live members: short notice when the CLI resumed, full briefing when fresh', () => {
  const r = interrupted((id) => id === 'p-lead')
  assert.throws(() => r.hub.resume(r.id), /still starting/)
  r.status.set('p-lead', 'idle')
  r.status.set('p-atlas', 'idle')
  const swarm = r.hub.resume(r.id)
  assert.equal(swarm.status, 'running')
  assert.equal(swarm.interrupted, undefined)
  const lead = r.typed.find((t) => t.id === 'p-lead')!.text
  assert.match(lead, /restarted and your session was resumed/)
  assert.match(lead, /Lead \(coordinator\)/)
  assert.ok(lead.includes(swarm.boardSlug))
  const atlas = r.typed.find((t) => t.id === 'p-atlas')!.text
  assert.match(atlas, /MISSION:/)
  // Nova's pane is gone: it stays left and gets nothing.
  assert.equal(r.typed.some((t) => t.id === 'p-nova'), false)
  assert.equal(r.hub.snapshot().members.find((m) => m.paneId === 'p-nova')!.activity, 'left')
  assert.equal(r.hub.getSwarm(r.id)!.status, 'running')
})

/** A team whose terminals the user keeps busy, so that nothing was typed, and what the disk has of it. */
function untyped(overrides: Partial<SwarmDeps> = {}) {
  let disk: SwarmSnapshot | undefined
  const checkpoint = (d: SwarmSnapshot) => { disk = structuredClone(d) }
  const f = fixture(undefined, undefined, { checkpoint, save: checkpoint, ...overrides })
  for (const id of ['p-lead', 'p-atlas', 'p-nova']) f.status.set(id, 'working')
  const { id } = f.start()
  f.tick()
  assert.deepEqual(f.typed, [])
  return { ...f, id, disk: () => disk!, listed: () => disk!.swarms[0].unbriefed ?? [] }
}
const again = (data: SwarmSnapshot | null | undefined, resumed: (id: string) => boolean | undefined = () => true) => {
  let disk = structuredClone(data!)
  const r = fixture(structuredClone(data!), undefined, { resumed, checkpoint: d => { disk = structuredClone(d) } })
  return { ...r, id: data!.swarms[0].id, to: (pane: string) => r.typed.filter(p => p.id === pane).map(p => p.text), disk: () => disk }
}

test('a conversation that goes on after a restart gets the briefing that was never typed into it, once', () => {
  const f = untyped()
  assert.deepEqual(f.listed(), ['p-lead', 'p-atlas', 'p-nova'])
  f.hub.send(f.id, 'user', 'Nova', 'look at the parser')
  // Closed once more without Resume: the other team is saved, this one still knows.
  const between = again(f.disk())
  between.start()
  const r = again(between.disk())
  const plan = r.hub.recovery(r.id)
  assert.deepEqual(plan.sessions.map(s => [s.session, s.briefing]), [['resumed', 'full'], ['resumed', 'none'], ['resumed', 'full']])
  r.status.set('p-lead', 'working')
  r.hub.resume(r.id, plan)
  assert.equal(r.hub.memberStates().find(m => m.name === 'Lead')!.mission?.stage, 'not_pasted')
  r.status.set('p-lead', 'idle')
  r.tick(); r.tick()
  for (const [pane, words] of [['p-lead', /restarted before it could give you this briefing/], ['p-nova', /look at the parser/]] as const) {
    const texts = r.to(pane)
    assert.equal(texts.length, 1)
    assert.equal(texts[0].split('MISSION:\nBuild it').length, 2)
    assert.match(texts[0], words)
    assert.doesNotMatch(texts[0], /your session was resumed/)
  }
  // Now they have it, and only the notice is new to them.
  const busy = again(r.disk())
  busy.status.set('p-lead', 'working')
  busy.hub.resume(busy.id)
  assert.deepEqual(busy.to('p-lead'), [])
  // Closed before even the notice was typed: that changes nothing about what the conversation has.
  const later = again(busy.saved())
  assert.deepEqual(later.disk().swarms.find(s => s.id === r.id)!.unbriefed, ['p-atlas'])
  later.hub.resume(later.id)
  assert.equal(later.to('p-lead').length, 1)
  assert.match(later.to('p-lead')[0], /your session was resumed[^]*includeBriefing/)
  assert.doesNotMatch(later.to('p-lead')[0], /MISSION:/)
})

test('the first byte of a briefing goes out only after the disk knows that it may have been given', () => {
  let full = true
  const seen: string[][] = []
  let answer: ((ok: boolean, outcome?: PromptOutcome) => void) | undefined
  const f: ReturnType<typeof untyped> = untyped({ sendPrompt: (id, _text, cb) => { if (id === 'p-lead') { seen.push(f.listed()); answer = cb } } })
  const { checkpoint } = (f.hub as unknown as { deps: SwarmDeps }).deps
  ;(f.hub as unknown as { deps: SwarmDeps }).deps.checkpoint = d => { if (full) throw Error('ENOSPC'); checkpoint!(d) }
  f.status.set('p-lead', 'idle')
  f.tick()
  assert.deepEqual(seen, [], 'Typed without a record of it')
  assert.equal(f.listed().includes('p-lead'), true)
  full = false
  f.tick(6000)
  assert.deepEqual(seen, [['p-atlas', 'p-nova']])
  // A crash now leaves it open whether the mission arrived: it is not typed twice, but the Lead learns where it is.
  const crashed = again(f.disk())
  crashed.hub.resume(crashed.id)
  assert.match(crashed.to('p-lead')[0], /your session was resumed[^]*includeBriefing/)
  assert.doesNotMatch(crashed.to('p-lead')[0], /MISSION:/)
  // The terminal refused it. So it is still to be given.
  f.status.set('p-lead', 'working')
  answer!(false, 'not_pasted')
  f.tick()
  assert.equal(f.listed().includes('p-lead'), true)
  f.status.set('p-lead', 'idle')
  f.tick(6000)
  // The user took it out of the input. It goes along with the next message, and nobody knows what else became of it.
  answer!(false, 'in_input')
  answer!(false, 'cleared')
  f.tick()
  assert.equal(f.listed().includes('p-lead'), false)
})

test('a terminal that refuses every paste is asked less and less often, and the disk still knows what it was not given', () => {
  let pastes = 0, writes = 0, refuse = true
  const at: number[] = []
  let now = 0
  const later: (() => void)[] = []
  const f: ReturnType<typeof untyped> = untyped({
    sendPrompt: (id, _text, cb) => {
      if (id !== 'p-lead') return cb?.(true)
      pastes++; at.push(now)
      // As a terminal does: the answer comes after the call.
      later.push(() => cb?.(!refuse, refuse ? 'not_pasted' : 'entered'))
    }
  })
  const deps = (f.hub as unknown as { deps: SwarmDeps }).deps, { checkpoint } = deps
  deps.checkpoint = d => { writes++; checkpoint!(d) }
  const step = (count: number) => { for (let i = 0; i < count; i++) { f.tick(500); now += 500; later.splice(0).forEach(answer => answer()) } }
  f.status.set('p-lead', 'idle')
  step(1)
  assert.equal(pastes, 1)
  assert.equal(f.listed().includes('p-lead'), true, 'Known at once, not with the next look')
  // The first refusal can be a key pressed at the wrong moment. That costs no time.
  f.tick(100); now += 100
  assert.equal(pastes, 2)
  later.splice(0).forEach(answer => answer())
  step(119)
  assert.equal(pastes >= 8 && pastes <= 12, true, String(at))
  assert.equal(writes, pastes)
  assert.equal(Math.max(...at.slice(1).map((time, i) => time - at[i])) <= 8000, true, String(at))
  f.tick()
  assert.equal(f.listed().includes('p-lead'), true, 'The disk took it for given')
  refuse = false
  step(17)
  const taken = pastes
  assert.equal(f.listed().includes('p-lead'), false)
  step(20)
  assert.equal(pastes, taken, 'Typed again')
  // It took one, so the next refusal is a first one again.
  refuse = true
  f.status.set('p-lead', 'working'); step(1)
  f.status.set('p-lead', 'idle'); step(25)
  at.length = 0
  f.hub.send(f.id, 'user', 'Lead', 'look at the parser')
  step(8)
  assert.equal(at[1] - at[0], 500, String(at))
})

test('the briefing of a conversation that began anew is still to be given when the app closes', () => {
  let resumed: boolean | undefined = true, started = 1
  const f = fixture(undefined, undefined, { resumed: () => resumed, info: id => ({ agent: id === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: started }) })
  f.start()
  f.tick()
  assert.equal(f.typed.filter(p => p.id === 'p-lead').length, 1)
  f.status.set('p-lead', 'working')
  resumed = false
  started++
  // Nothing else happens in the swarm that would save it.
  f.tick()
  assert.equal(f.saved()!.swarms[0].unbriefed?.includes('p-lead'), true)
  const r = again(f.saved())
  r.hub.resume(r.id)
  assert.match(r.to('p-lead')[0], /MISSION:\nBuild it/)
})

test('a Codex Lead that was started with its mission does not get it again after a restart', () => {
  let disk: SwarmSnapshot | undefined
  const f = fixture(undefined, undefined, { checkpoint: d => { disk = structuredClone(d) } })
  f.status.delete('p-lead')
  const members: SwarmMember[] = [{ paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'codex' }]
  f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members })
  assert.deepEqual(disk!.swarms[0].unbriefed, ['p-lead'])
  let prompt: string | undefined
  f.hub.launchPane('p-lead', p => { prompt = p })
  assert.match(prompt!, /includeBriefing/)
  assert.equal(disk!.swarms[0].unbriefed, undefined)
})

test('a Codex Lead is started with its mission only after the disk knows that it may have it', () => {
  let disk: SwarmSnapshot | undefined, full = false
  const f = fixture(undefined, undefined, {
    checkpoint: d => { if (full) throw Error('ENOSPC'); disk = structuredClone(d) }, save: d => { if (!full) disk = structuredClone(d) }
  })
  f.status.delete('p-lead')
  const members: SwarmMember[] = [{ paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'codex' }]
  const { id } = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members })
  const stage = () => (f.hub as unknown as { panes: Map<string, { mission?: { stage: string } }> }).panes.get('p-lead')!.mission?.stage
  const prompts: string[] = []
  full = true
  // The disk is full: the CLI starts without it, and it is typed once there is a record of it.
  f.hub.launchPane('p-lead', p => { prompts.push(p ?? 'none') })
  assert.deepEqual(prompts, ['none'])
  assert.equal(stage(), 'not_pasted')
  full = false
  // The CLI could not start: the mission is still to be given, on the disk as well.
  assert.throws(() => f.hub.launchPane('p-lead', () => { assert.equal(disk!.swarms[0].unbriefed, undefined); throw Error('spawn failed') }))
  assert.equal(stage(), 'not_pasted')
  f.tick()
  assert.deepEqual(disk!.swarms[0].unbriefed, ['p-lead'])
  f.hub.launchPane('p-lead', p => { prompts.push(p ?? 'none'); assert.equal(disk!.swarms[0].unbriefed, undefined) })
  assert.equal(prompts[1].includes(id), true)
  assert.equal(stage(), 'sent')
  f.status.set('p-lead', 'idle')
  f.tick(); f.tick(6000)
  assert.deepEqual(f.typed, [])
  assert.equal(disk!.swarms[0].unbriefed, undefined)
})

test('a Codex Lead that starts over after a restart gets its mission with the new CLI, once, and the disk knows before', () => {
  const members: SwarmMember[] = [{ paneId: 'p-atlas', name: 'Lead', role: 'coordinator', agent: 'codex' }]
  const first = fixture()
  first.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members })
  first.tick()
  let disk = structuredClone(first.saved()!), full = false, started = 1, saves = 0, refuse = true
  const prompts: string[] = [], listed = () => disk.swarms[0].unbriefed
  const f: ReturnType<typeof fixture> = fixture(structuredClone(disk), undefined, {
    resumed: () => false, info: () => ({ agent: 'codex', cwd: 'D:/x', startedAt: started }),
    checkpoint: d => { if (full) throw Error('ENOSPC'); disk = structuredClone(d) },
    save: d => { saves++; if (!full) disk = structuredClone(d) },
    startFreshLead: (id, prompt) => {
      assert.equal(listed(), undefined, 'Started with its mission before the disk knew')
      if (refuse) return false
      prompts.push(prompt)
      started++
      f.status.set(id, 'starting')
      f.hub.onStatus(id, 'starting')
      return true
    }
  })
  f.status.set('p-atlas', 'working')
  const { id } = f.hub.resume(disk.swarms[0].id)
  f.tick()
  assert.deepEqual(listed(), ['p-atlas'])
  // Nothing changes while it waits, so nothing is written.
  const before = saves
  f.tick(); f.tick()
  assert.equal(saves, before)
  // Neither the start nor the prompt goes out while the disk is full.
  full = true
  refuse = false
  f.status.set('p-atlas', 'idle')
  f.tick()
  assert.equal(prompts.length, 0)
  full = false
  f.tick(6000)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].includes(id), true)
  assert.equal(listed(), undefined)
  // The start replaced the CLI. That is not one more conversation to brief.
  f.status.set('p-atlas', 'idle')
  f.tick(); f.tick(6000)
  assert.equal(prompts.length, 1)
  assert.deepEqual(f.typed, [])
  assert.equal(listed(), undefined)
})

test('resume replays a pending request with the notice and leaves uninvolved members idle', () => {
  const r = interrupted(() => true)
  r.status.set('p-atlas', 'idle')
  r.status.set('p-nova', 'idle')
  r.hub.resume(r.id)
  r.hub.onStatus('p-atlas', 'idle')
  assert.deepEqual(r.typed.map((t) => t.id), ['p-atlas'])
  assert.match(r.typed[0].text, /restarted and your session was resumed[\s\S]*queued for atlas/)
  assert.doesNotMatch(r.typed[0].text, /do the thing/)
  assert.equal(r.hub.memberStates().find((m) => m.name === 'Nova')?.activity, 'idle')
})

test('a fresh Lead session resumes unfinished work instead of starting the mission over', () => {
  const r = interrupted(() => false)
  r.status.set('p-lead', 'idle')
  r.status.set('p-nova', 'idle')
  r.hub.resume(r.id)
  assert.deepEqual(r.typed.map((t) => t.id), ['p-lead'])
  assert.match(r.typed[0].text, /fresh session after an app restart[\s\S]*continue the remaining work without duplicating assignments/)
  assert.doesNotMatch(r.typed[0].text, /Start the mission now/)
})

test('recovery checks pane identity again, preserves a partial broadcast and only consumes a plan once', () => {
  const f = fixture()
  const team = f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  f.hub.send(team.id, 'user', 'all', 'one broadcast')
  const restored = fixture(structuredClone(f.saved()!), undefined, { resumed: id => id === 'p-atlas' })
  const { hub, status, typed } = restored
  status.set('p-nova', 'starting')
  status.delete('p-lead')
  const plan = hub.recovery(team.id)
  assert.deepEqual(plan.sessions.map(p => [p.paneId, p.terminal, p.session, p.messageIds.length]), [
    ['p-lead', 'missing', 'unknown', 0], ['p-atlas', 'running', 'resumed', 1], ['p-nova', 'starting', 'unknown', 0]
  ])
  assert.equal(typed.length, 0)
  status.set('p-nova', 'exited')
  assert.throws(() => hub.resume(team.id, plan), /changed/)
  const next = hub.recovery(team.id)
  assert.equal(next.sessions[2].terminal, 'exited')
  hub.resume(team.id, next)
  assert.throws(() => hub.resume(team.id, next))
  restored.tick()
  assert.deepEqual(typed.map(p => p.id), ['p-atlas'])
})

test('a stopped budget and an unanswered question suppress automatic restart prompts', () => {
  for (const paused of [true, false]) {
    const f = fixture()
    const team = f.start()
    if (paused) Object.assign(team, { paused: true, budget: { tokens: 75 } })
    else f.hub.send(team.id, 'Lead', 'user', 'QUESTION: Continue?')
    const g = fixture(structuredClone(f.hub.snapshot()), undefined, { resumed: () => true })
    g.hub.resume(team.id, g.hub.recovery(team.id))
    g.tick()
    assert.equal(g.typed.length, 0)
    assert.deepEqual(g.hub.getSwarm(team.id)?.budget, team.budget)
    assert.equal(!!g.hub.getSwarm(team.id)?.paused, paused)
  }
})

test('stopping an interrupted swarm gives up on resuming it', () => {
  const r = interrupted(() => false)
  r.hub.stop(r.id)
  assert.equal(r.hub.getSwarm(r.id)!.interrupted, undefined)
  r.status.set('p-lead', 'idle')
  assert.throws(() => r.hub.resume(r.id), /interrupted/)
})

test('skill commands are typed raw in the recipient CLI syntax, one at a time', () => {
  const f = fixture()
  f.start()
  const id = f.hub.snapshot().swarms[0].id
  f.tick()
  const before = f.typed.length
  f.hub.send(id, 'user', 'Nova', '/review the login flow', { skill: 'review', source: 'claude-command', args: 'the login flow' })
  f.hub.send(id, 'user', 'Atlas', '$tdd', { skill: 'tdd', source: 'codex-skill' })
  f.hub.send(id, 'user', 'Atlas', 'x', { skill: 'fix', source: 'codex-prompt', args: 'bug 7' })
  f.hub.send(id, 'user', 'Atlas', 'x', { skill: 'compact', source: 'builtin' })
  f.hub.send(id, 'user', 'Atlas', 'plain follow-up')
  assert.match(f.typed[before].text, /^You are "Nova"/)
  assert.match(f.typed[before + 1].text, /^You are "Atlas"/)
  f.tick()
  assert.deepEqual(f.typed.slice(before + 2).map((t) => t.text).sort(), ['$tdd', '/review the login flow'])
  f.hub.send(id, 'Atlas', 'user', 'Tests ready.')
  f.tick()
  assert.equal(f.typed.at(-1)!.text, '/prompts:fix bug 7')
  f.hub.send(id, 'Atlas', 'user', 'Fixed bug 7.')
  f.tick()
  assert.equal(f.typed.at(-1)!.text, '/compact')
  f.tick()
  assert.match(f.typed.at(-1)!.text, /^\[Swarm message #\d+ from the user to you · [a-f0-9]{6}\]\nplain follow-up/)
})

test('a skill the recipient CLI cannot run natively is sent as a normal wrapped request', () => {
  const f = fixture()
  f.start()
  const id = f.hub.snapshot().swarms[0].id
  f.tick()
  f.hub.send(id, 'user', 'Atlas', '/hyperframes make a video', { skill: 'hyperframes', source: 'claude-skill', args: 'make a video' })
  const text = f.typed.at(-1)!.text
  assert.match(text, /\[Swarm message #\d+ from the user to you · [a-f0-9]{6}\]\nYou are "Atlas"[\s\S]*Run the "hyperframes" skill\/command \(from claude-skill\): make a video/)
  assert.match(text, /SKILL\.md/)
})

test('invalid commands are rejected and only the user may send one', () => {
  const f = fixture()
  f.start()
  const id = f.hub.snapshot().swarms[0].id
  assert.throws(() => f.hub.send(id, 'user', 'Nova', 'x', { skill: 'bad name!', source: 'builtin' }), /skill name/)
  assert.throws(() => f.hub.send(id, 'user', 'Nova', 'x', { skill: 'ok', source: 'nope' as never }), /source/)
  assert.throws(() => f.hub.send(id, 'user', 'Nova', 'x', { skill: 'ok', source: 'builtin', args: 'a'.repeat(8001) }), /arguments/)
  assert.throws(() => f.hub.send(id, 'Lead', 'Nova', 'x', { skill: 'compact', source: 'builtin' }), /Only the user/)
})

test('a raw command stays queued through its recipient’s briefing and then goes through the lifecycle', () => {
  const f = fixture()
  f.start()
  const id = f.hub.snapshot().swarms[0].id
  f.tick()
  f.status.set('p-nova', 'working')
  const m = f.hub.send(id, 'user', 'Nova', '/compact', { skill: 'compact', source: 'builtin' })
  assert.equal(m.status, 'queued')
  assert.equal(m.command?.skill, 'compact')
  f.status.set('p-nova', 'idle')
  f.tick()
  assert.equal(m.status, 'queued')
  assert.match(f.typed.at(-1)!.text, /^You are "Nova"/)
  f.tick()
  assert.equal(m.status, 'delivered')
  assert.equal(f.typed.at(-1)!.text, '/compact')
  f.tick(2000)
  assert.equal(m.status, 'delivered')
  assert.equal(m.deliveries?.['p-nova'].state, 'ended')
})

test('one send_message reaches several teammates and wakes each', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  const { messages } = f.hub.sendMany(swarm.id, 'Atlas', 'coordinator, Nova', '', 'parser done: src/parse.ts, tests pass')
  assert.deepEqual(messages.map((m) => m.to), ['Lead', 'Nova'])
  assert.deepEqual(f.typed.slice(1).map((t) => t.id).sort(), ['p-lead', 'p-nova'])
  assert.ok(messages.every((m) => !m.quiet))
})

test('cc never wakes a member and rides along with its next real message', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.sendMany(swarm.id, 'Lead', 'Atlas', 'Nova', 'Atlas: build the parser in src/parse.ts')
  assert.deepEqual(f.typed.slice(1).map((t) => t.id), ['p-atlas'])
  f.tick()
  assert.equal(f.typed.length, 2)
  assert.equal(f.hub.memberStates().find((s) => s.name === 'Nova')!.pending, 0)
  f.hub.send(swarm.id, 'Atlas', 'Nova', 'please review src/parse.ts')
  const nova = f.typed.slice(2).find((t) => t.id === 'p-nova')!.text
  assert.match(nova, /please review src\/parse\.ts/)
  assert.match(nova, /Lead \(coordinator\) \[cc: for your information, do not reply\]: Atlas: build the parser/)
  // The real message comes first even though the cc arrived earlier.
  assert.ok(nova.indexOf('please review') < nova.indexOf('build the parser'))
})

test('an acknowledgement is sent as cc and wakes nobody', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  const { messages, acknowledgement } = f.hub.sendMany(swarm.id, 'Lead', 'Atlas, Nova', '', 'Thanks — logged. No reply needed.')
  assert.equal(acknowledgement, true)
  assert.ok(messages.every((m) => m.quiet))
  f.tick()
  assert.equal(f.typed.length, 1)
})

test('a bad recipient sends nothing, and self or duplicate names are dropped', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  assert.throws(() => f.hub.sendMany(swarm.id, 'Lead', 'Atlas, Nobody', '', 'x'), /Unknown recipient "Nobody"/)
  assert.equal(f.hub.snapshot().messages.length, 0)
  assert.throws(() => f.hub.sendMany(swarm.id, 'Lead', 'Lead', '', 'x'), /other than yourself/)
  const { messages } = f.hub.sendMany(swarm.id, 'Lead', 'atlas, Atlas, Lead', 'Atlas, Nova', 'do the lexer')
  assert.deepEqual(messages.map((m) => [m.to, !!m.quiet]), [['Atlas', false], ['Nova', true]])
})

test('a burst of teammate messages is typed in one turn; the user is never held', () => {
  const f = fixture(undefined, { coalesceMs: 8000, maxHoldMs: 30_000 })
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'Atlas', 'Lead', 'one')
  f.tick(3000)
  f.hub.send(swarm.id, 'Nova', 'Lead', 'two')
  f.tick(3000)
  assert.equal(f.typed.length, 1)
  f.tick(6000)
  assert.equal(f.typed.length, 2)
  assert.match(f.typed[1].text, /\[2 swarm messages to you, #\d+ to #\d+ · [a-f0-9]{6}\][\s\S]*one[\s\S]*two/)
  f.tick()
  f.hub.send(swarm.id, 'user', 'Atlas', 'status?')
  assert.equal(f.typed.length, 3)
})

test('a steady stream of teammate messages still goes out after maxHoldMs', () => {
  const f = fixture(undefined, { coalesceMs: 8000, maxHoldMs: 20_000 })
  const swarm = f.start()
  f.tick()
  for (let i = 0; i < 5; i++) {
    f.hub.send(swarm.id, 'Atlas', 'Lead', `update ${i}`)
    f.tick(5000)
  }
  assert.equal(f.typed.filter((t) => t.id === 'p-lead').length, 2)
})

test('acknowledgement detection keeps anything that asks or assigns', () => {
  for (const t of ['Thanks — logged.', 'Logged, thanks.', '👍', 'Lead: got it', 'Confirmed, all logged. No reply needed.', 'Great work, your files are frozen. No reply needed.'])
    assert.equal(isAcknowledgement(t), true, t)
  for (const t of ['Thanks. Next: run the perf pass.', 'Thanks — can you check 10-textures?', 'Confirmed PACK GPU blocker: atlas resize fails with GL_INVALID_VALUE in src/10-textures.js rebuild() after a 16→32 swap, details in tools/out', 'Fix the parser now, no reply needed', 'Logged weather approved. Review 65-redstone meanwhile'])
    assert.equal(isAcknowledgement(t), false, t)
  assert.deepEqual(recipientList(' Forge, Nova ;Lead,'), ['Forge', 'Nova', 'Lead'])
  assert.deepEqual(recipientList(['Forge', ' Nova ']), ['Forge', 'Nova'])
})

test('briefings forbid acknowledgements and ask for one combined report', () => {
  const f = fixture()
  const swarm = f.start()
  const atlas = buildBriefing(swarm, swarm.members[1])
  assert.match(atlas, /NEVER send acknowledgements/)
  assert.match(atlas, /in a single send_message/)
  assert.doesNotMatch(atlas, /ALWAYS answer/)
})

test('a member past the context limit is compacted before its next message, which follows once it is done', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'Lead', 'Nova', 'review the first change')
  f.status.set('p-nova', 'working'); f.tick()
  f.status.set('p-nova', 'idle'); f.tick()
  f.hub.send(swarm.id, 'Nova', 'Lead', 'Reviewed the first change.')
  f.contexts.set('p-nova', { tokens: 200_000, at: f.now() })
  f.hub.send(swarm.id, 'Lead', 'Nova', 'review src/a.ts')
  let nova = f.typed.filter((t) => t.id === 'p-nova')
  assert.equal(nova.length, 2)
  assert.match(nova[1].text, /^\/compact Keep:/)
  assert.match(f.hub.memberStates().find((s) => s.name === 'Nova')!.current!.text, /Compacting context \(200k tokens\)/)
  f.status.set('p-nova', 'working')
  f.tick()
  assert.equal(f.typed.filter((t) => t.id === 'p-nova').length, 2)
  f.status.set('p-nova', 'idle')
  f.tick()
  nova = f.typed.filter((t) => t.id === 'p-nova')
  assert.equal(nova.length, 3)
  assert.match(nova[2].text, /review src\/a\.ts/)
})

test('no compaction for a member with nothing to do, nor when turned off', () => {
  const f = fixture()
  f.start()
  f.tick()
  f.contexts.set('p-nova', { tokens: 900_000, at: f.now() })
  f.tick()
  assert.equal(f.typed.length, 1)
  const off = fixture(undefined, { compactAtTokens: 0 })
  const swarm = off.start()
  off.tick()
  off.hub.send(swarm.id, 'Lead', 'Nova', 'review the first change')
  off.status.set('p-nova', 'working'); off.tick()
  off.status.set('p-nova', 'idle'); off.tick()
  off.contexts.set('p-nova', { tokens: 900_000, at: off.now() })
  off.hub.send(swarm.id, 'Lead', 'Nova', 'go')
  assert.deepEqual(off.typed.filter((t) => t.id === 'p-nova').map((t) => /^\/compact/.test(t.text)), [false, false])
})

test('after a compaction, the next one needs a finished turn and a newer reading', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'Lead', 'Nova', 'review the first change')
  f.status.set('p-nova', 'working'); f.tick()
  f.status.set('p-nova', 'idle'); f.tick()
  f.hub.send(swarm.id, 'Nova', 'Lead', 'Reviewed the first change.')
  f.contexts.set('p-nova', { tokens: 200_000, at: f.now() })
  f.hub.send(swarm.id, 'Lead', 'Nova', 'one')
  f.status.set('p-nova', 'working')
  f.tick()
  f.status.set('p-nova', 'idle')
  f.tick() // compaction over; "one" typed
  f.status.set('p-nova', 'working')
  f.tick()
  f.status.set('p-nova', 'idle')
  f.tick(2000)
  f.hub.send(swarm.id, 'Nova', 'Lead', 'Reviewed one.')
  // The reading still predates the compaction: no new /compact.
  f.hub.send(swarm.id, 'Lead', 'Nova', 'two')
  const texts = (): string[] => f.typed.filter((t) => t.id === 'p-nova').map((t) => t.text)
  assert.equal(texts().filter((t) => t.startsWith('/compact')).length, 1)
  assert.match(texts().at(-1)!, /two/)
  f.status.set('p-nova', 'working')
  f.tick()
  f.status.set('p-nova', 'idle')
  f.tick(2000)
  f.hub.send(swarm.id, 'Nova', 'Lead', 'Reviewed two.')
  f.contexts.set('p-nova', { tokens: 180_000, at: f.now() })
  f.hub.send(swarm.id, 'Lead', 'Nova', 'three')
  assert.equal(texts().filter((t) => t.startsWith('/compact')).length, 2)
})

test('compact commands per CLI', () => {
  assert.equal(compactCommand('codex'), '/compact')
  assert.match(compactCommand('claude')!, /^\/compact Keep: /)
  assert.equal(compactCommand('antigravity'), null)
})

/** Usage of a member that has spent `usd` worth of output at Opus prices ($20 per million output tokens). */
const spent = (usd: number, extra: Partial<PaneUsage> = {}): PaneUsage => ({
  agent: 'claude', model: 'claude-opus-5-5', context: 50_000, contextAt: 1,
  totals: { ...emptyTotals(), requests: 3, output: usd * 50_000 }, ...extra
})

test('member states carry token use and estimated cost', () => {
  const f = fixture()
  f.start()
  f.usages.set('p-lead', spent(2))
  f.tick()
  const lead = f.hub.memberStates().find((s) => s.name === 'Lead')!
  assert.equal(lead.usage?.requests, 3)
  assert.equal(lead.usage?.context, 50_000)
  assert.ok(Math.abs(lead.usage!.usd! - 2) < 1e-9)
  assert.equal(f.hub.memberStates().find((s) => s.name === 'Atlas')!.usage, undefined)
})

test('budget: warns once at 80%, pauses teammate messages at 100%, user messages still go through', () => {
  const f = fixture()
  const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', budget: { usd: 10 }, members: [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
    { paneId: 'p-atlas', name: 'Atlas', role: 'builder', agent: 'codex' },
    { paneId: 'p-nova', name: 'Nova', role: 'reviewer', agent: 'claude' }
  ] })
  assert.deepEqual(swarm.budget, { usd: 10 })
  f.tick()
  f.usages.set('p-lead', spent(8.5))
  f.tick()
  f.tick()
  assert.equal(f.notes.filter((n) => /85% of its budget/.test(n)).length, 1)
  f.usages.set('p-atlas', spent(2))
  f.tick()
  assert.equal(f.hub.snapshot().swarms[0].paused, true)
  assert.ok(f.notes.some((n) => /Swarm paused: budget reached/.test(n)))
  const before = f.typed.length
  f.hub.send(swarm.id, 'Lead', 'Nova', 'review it')
  f.tick()
  assert.equal(f.typed.length, before)
  f.hub.send(swarm.id, 'user', 'Nova', 'wrap up')
  const nova = f.typed.slice(before)
  assert.equal(nova.length, 1)
  assert.match(nova[0].text, /wrap up/)
  assert.doesNotMatch(nova[0].text, /review it/)
  // Raising the budget lifts the pause and the held message goes out.
  f.status.set('p-nova', 'working')
  f.tick()
  f.status.set('p-nova', 'idle')
  f.tick(2000)
  f.hub.setBudget(swarm.id, { usd: 20 })
  assert.equal(f.hub.snapshot().swarms[0].paused, undefined)
  f.tick()
  assert.match(f.typed.at(-1)!.text, /review it/)
})

test('a copied Codex session neither crosses the Swarm budget nor inherits the source account limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = join(dir, 'a'), b = join(dir, 'b')
  mkdirSync(a)
  const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let file = join(a, `rollout-${sessionId}.jsonl`)
  const event = (used: number, input: number) => JSON.stringify({
    type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: used } },
      info: { total_token_usage: { input_tokens: input, total_tokens: input } } }
  }) + '\n'
  writeFileSync(file, event(99, 1000))
  const reader = () => new UsageTracker(async () => ({ agent: 'codex', file }), 37)
  const live = reader()
  assert.equal((await live.refresh('p-atlas'))?.quota?.primary?.usedPercent, 99)
  file = await copySession({ sessionId, file }, a, b)
  const f = fixture()
  f.hub.setBudget(f.start().id, { tokens: 1500 })
  for (const tracker of [live, reader()]) {
    const usage = (await tracker.refresh('p-atlas'))!
    f.usages.set('p-atlas', usage)
    f.tick()
    assert.equal(usage.totals.input, 1000)
    assert.equal(f.hub.snapshot().swarms[0].paused, undefined)
    assert.equal(f.notes.some((note) => /budget|Codex plan/i.test(note)), false)
    assert.equal(usage.quota, undefined)
  }
  appendFileSync(file, event(15, 1600))
  const next = (await live.refresh('p-atlas'))!
  assert.equal(next.quota?.primary?.usedPercent, 15)
  f.usages.set('p-atlas', next)
  f.tick()
  assert.ok(f.hub.snapshot().swarms[0].paused)
})

test('setBudget validates, and clearing it removes the limit', () => {
  const f = fixture()
  const swarm = f.start()
  assert.throws(() => f.hub.setBudget(swarm.id, { usd: -1 }), /positive amount/)
  assert.deepEqual(f.hub.setBudget(swarm.id, { tokens: 2_000_000.4 }).budget, { tokens: 2_000_000 })
  assert.equal(f.hub.setBudget(swarm.id, null).budget, undefined)
})

test('a Codex member past 80% of its plan quota is warned about once per window', () => {
  const f = fixture()
  f.start()
  const quota = (pct: number, resetsAt: number): PaneUsage => ({
    agent: 'codex', model: 'gpt-6.1-sol', context: 1, contextAt: 1, totals: { ...emptyTotals(), requests: 1 },
    quota: { plan: 'plus', primary: { usedPercent: pct, resetsAt }, secondary: { usedPercent: 40 }, at: 1 }
  })
  f.usages.set('p-atlas', quota(70, 1000))
  f.tick()
  assert.equal(f.notes.filter((n) => /Codex plan/.test(n)).length, 0)
  f.usages.set('p-atlas', quota(85, 1000))
  f.tick()
  f.usages.set('p-atlas', quota(95, 1000))
  f.tick()
  assert.equal(f.notes.filter((n) => /Atlas: Codex plan/.test(n)).length, 1)
  f.usages.set('p-atlas', quota(82, 2000))
  f.tick()
  assert.equal(f.notes.filter((n) => /Atlas: Codex plan/.test(n)).length, 2)
  assert.equal(f.hub.memberStates().find((s) => s.name === 'Atlas')!.usage?.quota5h, 82)
})

test('task mode through the hub: a builder is lent, cleared, given the task; its chat waits; it is re-briefed after', async () => {
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
  const f = fixture(undefined)
  const typedFor = (id: string): string[] => f.typed.filter((t) => t.id === id).map((t) => t.text)
  // A hub with task mode: no worktrees here, so the task runs in the workspace without review or merge.
  const hub = new SwarmHub({
    status: (id) => f.status.get(id), sendPrompt: (id, text, cb) => { f.typed.push({ id, text }); cb?.(true) }, write: (id, data) => f.typed.push({ id, text: `<write ${JSON.stringify(data)}>` }),
    restart: (id) => { f.restarts.push(id); f.status.set(id, 'starting'); return true },
    screen: (id) => f.screenOverride.get(id) ?? (id === 'p-atlas' ? `${CODEX_READY}\n${typedFor(id).length}` : CLAUDE_READY), lastOutputAt: () => f.now(), emit: () => undefined, save: () => undefined,
    answer: async (_id, since) => since <= f.now() ? 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass' : undefined,
    notify: () => undefined, now: () => f.now(), timing: { settleMs: 1000, coalesceMs: 0 },
    tasks: {
      now: () => f.now(), prepare: async () => undefined, verify: async () => ({ status: 'passed', results: [] }), snapshot: async () => 'rev',
      merge: async () => ({ mergedCommit: 'x', taskCommit: 'x' }), rootChanges: async () => [], sleep: async () => undefined
    }
  })
  for (const id of ['p-lead', 'p-atlas']) f.status.set(id, 'idle')
  const swarm = hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Build it', members: [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
    { paneId: 'p-atlas', name: 'Atlas', role: 'builder', agent: 'codex' }
  ] })
  const step = async (ms = 1500): Promise<void> => { f.tick(ms); hub.pump(); await settle() }
  await step()
  assert.deepEqual(typedFor('p-atlas'), [])
  assert.throws(() => hub.createTasks(swarm.id, 'Atlas', [{ title: 'A', spec: 'x' }]), /Only the coordinator \(Lead\)/)
  hub.createTasks(swarm.id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write the parser.' }])
  await settle()
  hub.pump()
  await settle()
  assert.deepEqual(f.restarts, ['p-atlas'])
  assert.ok(!typedFor('p-atlas').some((t) => t === '/new' || t === '/clear'))
  assert.match(hub.tasksOf(swarm.id)[0].note!, /Waiting for Atlas's CLI to start; answer any prompt/)
  assert.match(hub.memberStates().find((s) => s.name === 'Atlas')!.current!.text, /^Task: Parser/)
  assert.equal(hub.memoryScope('p-atlas')?.taskId, hub.tasksOf(swarm.id)[0].id)
  assert.match(hub.memoryScope('p-atlas')!.query, /Write the parser/)
  assert.equal(hub.memoryScope('p-atlas')?.boardSlug, swarm.boardSlug)
  assert.equal(hub.memoryScope('p-lead')?.taskId, undefined)
  hub.send(swarm.id, 'Lead', 'Atlas', 'QUESTION: status?')
  const before = typedFor('p-atlas').length
  f.status.set('p-atlas', 'idle')
  f.screenOverride.set('p-atlas', 'Do you trust this folder?\nEnter to confirm')
  await step(60_000)
  assert.equal(typedFor('p-atlas').length, before, 'a dialog blocks delivery even past the blind timeout')
  f.screenOverride.set('p-atlas', 'Loading Codex…')
  // A loading screen can use the existing blind timeout; this test then shows the normal ready screen.
  f.status.set('p-atlas', 'starting')
  await step()
  assert.equal(typedFor('p-atlas').length, before)
  f.screenOverride.delete('p-atlas')
  f.status.set('p-atlas', 'idle')
  await step()
  const prompt = typedFor('p-atlas').at(-1)!
  assert.match(prompt, /^\[swarm task t\w+ · \d+\]\nYou are Atlas, the builder/)
  assert.ok(!typedFor('p-atlas').some((t) => /QUESTION: status\?/.test(t)), 'chat waits while lent')
  f.status.set('p-atlas', 'working')
  await step()
  f.status.set('p-atlas', 'idle')
  await step()
  await step()
  assert.equal(hub.tasksOf(swarm.id)[0].status, 'awaiting_lead')
  assert.equal(hub.tasksOf(swarm.id)[0].assignee, 'Atlas')
  assert.match(hub.tasksOf(swarm.id)[0].summary!, /RESULT: done/)
  assert.equal(hub.memoryScope('p-atlas')?.taskId, undefined, 'released member returns to mission memory scope')
  const digest = hub.snapshot().messages.find((m) => m.from === 'Tasks')!
  assert.equal(digest.to, 'Lead')
  assert.match(digest.text, /Parser[\s\S]*awaiting_lead/)
  // Given back: the next prompt carries both the briefing and the waiting question.
  await step()
  await step()
  const after = typedFor('p-atlas').slice(typedFor('p-atlas').indexOf(prompt) + 1)
  assert.equal(after.length, 1)
  assert.ok(typedFor('p-lead').some(t => t.includes('Tasks waiting for your decision now: ' + digest.task!.id + ' awaiting_lead v')))
  assert.doesNotMatch(after[0], /Tasks waiting for your decision now/)
  assert.match(after[0], /^\[Swarm message #\d+ [^\n]+\n\[swarm briefing Atlas · \d+\][\s\S]*You are "Atlas", the Builder[\s\S]*QUESTION: status\?/)
  hub.createTasks(swarm.id, 'Lead', [{ title: 'Next', execution: 'delegated', spec: 'y' }])
  await step()
  assert.equal(hub.tasksOf(swarm.id)[1].status, 'running')
  hub.stop(swarm.id)
  await settle()
  assert.equal(hub.memoryScope('p-atlas'), undefined, 'stopped swarms cannot leave an active memory task')
  assert.equal(hub.tasksOf(swarm.id)[1].status, 'cancelled')
  assert.ok(typedFor('p-atlas').includes(`<write ${JSON.stringify('\x03')}>`), 'the lent member is interrupted')
})

test('a scout starts over instead of compacting once its conversation is large, and is briefed again', async () => {
  const f = fixture()
  const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Fix it', members: [
    { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude' },
    { paneId: 'p-nova', name: 'Scout', role: 'scout', agent: 'claude' }
  ] })
  f.tick()
  f.hub.send(swarm.id, 'Lead', 'Scout', 'QUESTION: what handles input?')
  f.status.set('p-nova', 'working'); f.tick()
  f.status.set('p-nova', 'idle'); f.tick()
  f.hub.send(swarm.id, 'Scout', 'Lead', 'Input handled by parser.')
  f.contexts.set('p-nova', { tokens: 70_000, at: f.now() })
  f.hub.send(swarm.id, 'Lead', 'Scout', 'QUESTION: where is the parser?')
  const scout = (): string[] => f.typed.filter((t) => t.id === 'p-nova').map((t) => t.text)
  assert.deepEqual(f.restarts, ['p-nova'])
  assert.ok(!scout().includes('/clear'))
  assert.match(f.hub.memberStates().find((s) => s.name === 'Scout')!.current!.text, /Starting over \(70k tokens\)/)
  f.status.set('p-nova', 'working')
  f.tick()
  f.status.set('p-nova', 'idle')
  f.tick()
  await new Promise((r) => setImmediate(r))
  assert.equal(scout().length, 2)
  assert.match(scout().at(-1)!, /^\[Swarm message #\d+ [^\n]+\n\[swarm briefing Scout · \d+\][\s\S]*where is the parser\?/)
})

test('member messages are capped and briefings teach the standard message and board forms', () => {
  const f = fixture()
  const swarm = f.start()
  f.tick()
  assert.throws(() => f.hub.sendMany(swarm.id, 'Atlas', 'Lead', '', 'x'.repeat(2001)), /limited to 2000 characters \(this one has 2001\)[\s\S]*standard form/)
  assert.equal(f.hub.snapshot().messages.length, 0)
  f.hub.send(swarm.id, 'user', 'Lead', 'y'.repeat(5000))
  const atlas = buildBriefing(swarm, swarm.members[1])
  assert.match(atlas, /KIND: one-line summary {8}\(KIND = ASSIGN, DONE, BLOCKED, QUESTION, REVIEW or DECISION\)/)
  assert.match(atlas, /memory_append ONE short line: "HH:MM <your name> <KIND>: summary \(files\)"/)
  assert.match(atlas, /as a DONE message in the standard form/)
})

const settleTasks = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
const taskDeps = (): NonNullable<SwarmDeps['tasks']> => ({
  now: () => 1_000_000,
  prepare: async () => undefined,
  verify: async () => ({ status: 'passed', results: [] }),
  snapshot: async () => 'rev', merge: async () => ({ mergedCommit: 'commit', taskCommit: 'commit' }), rootChanges: async () => [], sleep: async () => undefined
})

test('a tracked default task completes in the Lead turn with zero or two idle builders', async () => {
  for (const builders of [0, 2]) {
    const checks: string[][] = []
    const diff = '+label\n'.repeat(3000)
    const f = fixture(undefined, undefined, { tasks: { ...taskDeps(), rootDiff: async () => diff, verify: async (_cwd, commands) => {
      checks.push(commands)
      return { status: 'passed', revision: 'rev', results: [{ command: commands[0], exitCode: 0, output: 'OK', durationMs: 8 }] }
    } } })
    const members: SwarmMember[] = [{ paneId: 'lead', name: 'Captain', role: 'coordinator', agent: 'claude', model: 'lead-model' }]
    for (let i = 0; i < builders; i++) members.push({ paneId: `b${i}`, name: `Builder${i}`, role: 'builder', agent: 'codex' })
    for (const m of members) f.status.set(m.paneId, 'idle')
    const swarm = f.hub.start({ workspaceId: 'w', root: 'D:/x', mission: 'Fix the label', members })
    const handle = swarmToolHandler(() => f.hub)
    const call = async (name: string, args: Record<string, unknown>) => (await handle({} as MainContext, 'lead', name, args))!
    const created = await call('create_tasks', { tasks: [{ title: 'Label', spec: swarm.mission, acceptance: ['Label visible'], checks: ['npm test'] }] })
    assert.match(created.text, /Captain's current session/)
    const [task] = f.hub.tasksOf(swarm.id)
    assert.deepEqual([task.execution, task.assignee, task.agent, task.model, task.requestReview], ['lead', 'Captain', 'claude', 'lead-model', false])
    assert.match((await call('task_status', {})).text, /awaiting_lead by Captain/)
    const { evidence } = JSON.parse((await call('inspect_task', { id: task.id, integrated: true })).text)
    assert.ok(evidence.diff.length < 3200)
    assert.match(evidence.diff, /Preview truncated.*D:\/x/)
    assert.equal((await f.hub.inspectTask(swarm.id, task.id, true)).evidence.diff, diff)
    // Earlier corrections are shortened by default and complete on request.
    const long = 'Reason '.repeat(400)
    Object.assign(f.hub.tasksOf(swarm.id)[0], { unconfirmedReview: { status: 'invalid', approved: false, notes: 'Read me' },
      decisions: [{ action: 'revise', by: 'Captain', at: 1, reason: long }, { action: 'verify', by: 'Captain', at: 2, reason: 'Run them' }] })
    const [short, full] = await Promise.all([{}, { full: true }].map(async (more) => (await call('inspect_task', { id: task.id, integrated: true, ...more })).text))
    assert.ok(short.length < full.length - 2000)
    assert.match(JSON.parse(short).shortened, /earlier decisions.*full: true/)
    assert.equal(JSON.parse(full).evidence.task.decisions[0].reason, long)
    assert.match((await call('task_status', {})).text, /later review could not be tied to a file version/)
    const result = await call('decide_task', { id: task.id, action: 'record_integrated', expected_version: evidence.version,
      revision: evidence.revision, reason: 'Checked the rendered label', evidence: [{ criterion: 'Label visible', evidence: 'Rendered view shows the expected text' }] })
    assert.equal(JSON.parse(result.text).status, 'done')
    assert.ok(result.text.length < 1200, 'a decision answers with what it changed, not with the whole record')
    await call('send_message', { to: 'user', text: 'DONE: fixed and checked the label' })
    f.tick(60_000)
    assert.deepEqual(checks, [['npm test']])
    assert.deepEqual(f.typed.map((p) => p.id), ['lead'], 'the tool response also avoids a second Lead notification turn')
    assert.deepEqual(f.restarts, [])
    assert.equal(f.hub.livePanes().length, builders + 1)
  }
})

test('transcript answers win over CLI chrome for task summaries, review verdicts and chat fallback', async () => {
  const requests: Array<{ id: string; since: number }> = []
  const f = fixture(undefined, undefined, {
    tasks: {
      ...taskDeps(),
      now: (): number => f.now(),
      prepare: async () => ({ path: 'D:/wt', branch: 'task', repositoryPath: 'D:/x', baseCommit: 'base', baseBranch: 'main' })
    },
    answer: async (id, since) => {
      requests.push({ id, since })
      return id === 'p-nova' ? 'APPROVED\nChecks and criteria pass.' : 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass'
    }
  })
  const swarm = f.start()
  f.tick()
  const sentAt = f.now()
  const [task] = f.hub.createTasks(swarm.id, 'Lead', [{ title: 'Parser', execution: 'delegated', requestReview: true, spec: 'Fix it.' }])
  await settleTasks()
  const chrome = '⚠ weekly limit: 18% left\nGPT-6-Luna high · ~\\.codex\\worktrees\\35d0\\swarm'
  f.screenOverride.set('p-atlas', `${CODEX_READY}\n${chrome}`)
  f.status.set('p-atlas', 'idle')
  f.tick()
  await settleTasks()
  f.status.set('p-atlas', 'working'); f.tick()
  f.status.set('p-atlas', 'idle'); f.tick()
  await settleTasks()
  assert.equal(f.hub.tasksOf(swarm.id)[0].status, 'reviewing')
  f.status.set('p-nova', 'idle'); f.tick()
  await settleTasks()
  f.status.set('p-nova', 'working'); f.tick()
  f.screenOverride.set('p-nova', chrome + '\n' + CLAUDE_READY)
  f.status.set('p-nova', 'idle'); f.tick()
  await settleTasks()
  assert.equal(f.hub.tasksOf(swarm.id)[0].status, 'awaiting_lead')
  assert.equal(f.hub.tasksOf(swarm.id)[0].summary, 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass')
  assert.equal(f.hub.tasksOf(swarm.id)[0].review?.approved, true)
  assert.deepEqual(f.typed.filter((t) => t.id === 'p-nova').map((t) => t.text.startsWith('[swarm review')), [true])
  assert.ok(requests.every((r) => r.since >= sentAt))
  assert.deepEqual(requests.slice(0, 2).map((r) => r.id), ['p-atlas', 'p-nova'])
  assert.ok(f.hub.snapshot().messages.find((m) => m.from === 'Tasks')!.text.includes(task.id))
  f.status.set('p-lead', 'working'); f.tick()
  f.status.set('p-lead', 'idle'); f.tick()
  await settleTasks()
  f.hub.send(swarm.id, 'user', 'Lead', 'is it done?')
  f.status.set('p-lead', 'working'); f.tick()
  f.screenOverride.set('p-lead', chrome + '\n' + CLAUDE_READY)
  f.status.set('p-lead', 'idle'); f.tick()
  await settleTasks()
  assert.match(f.hub.snapshot().messages.find((m) => m.from === 'Lead' && m.to === 'user')!.text, /^RESULT: done/)
  f.hub.stop(swarm.id)
})

test('screen fallback removes Codex quota, warnings, model footer and spinner lines', () => {
  const screen = '• APPROVED\n  All checks pass.\n⚠ weekly limit: 18% left\nweekly limit: 18% left\nGPT-6-Luna high · ~\\.codex\\worktrees\\35d0\\swarm\n⠋ Working (3s)\n• Working (1m 3s • esc to interrupt)\n• Worked for 4s\n› \n? for shortcuts'
  assert.equal(lastAnswer(screen), 'APPROVED\nAll checks pass.')
  assert.equal(lastAnswer('⚠ weekly limit: 18% left\nGPT-6-Luna high · ~\\.codex\\worktrees\\35d0\\swarm'), '')
})

test('chat falls back to a cleaned screen when no transcript answer is newer than the prompt', async () => {
  const f = fixture(undefined, undefined, { answer: async () => undefined })
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Atlas', 'is it done?')
  f.status.set('p-atlas', 'working'); f.tick()
  f.screenOverride.set('p-atlas', '• Done.\n⚠ weekly limit: 18% left\nGPT-6-Luna high · ~\\.codex\\worktrees\\35d0\\swarm\n› \n? for shortcuts')
  f.status.set('p-atlas', 'idle'); f.tick()
  await settleTasks()
  assert.equal(f.memorized.length, 0)
  f.tick()
  await settleTasks()
  const reply = f.hub.snapshot().messages.find((m) => m.from === 'Atlas' && m.to === 'user')!
  assert.match(reply.text, /^Done\.\n/)
  assert.doesNotMatch(reply.text, /weekly limit|GPT-6|worktrees/)
})

test('a member cannot restart for a task while its chat transcript answer is still being read', async () => {
  let resolve!: (text: string) => void
  const pending = new Promise<string>((done) => { resolve = done })
  const f = fixture(undefined, undefined, { answer: () => pending, tasks: taskDeps() })
  const swarm = f.start()
  f.tick()
  f.hub.send(swarm.id, 'user', 'Atlas', 'Finish the chat work.')
  f.status.set('p-atlas', 'working'); f.tick()
  f.status.set('p-atlas', 'idle'); f.tick()
  f.hub.createTasks(swarm.id, 'Lead', [{ title: 'Next', execution: 'delegated', spec: 'Do the next task.' }])
  assert.deepEqual(f.restarts, [])
  assert.equal(f.hub.tasksOf(swarm.id)[0].status, 'queued')
  resolve('Chat work finished.')
  await settleTasks()
  assert.match(f.hub.snapshot().messages.find((m) => m.from === 'Atlas' && m.to === 'user')!.text, /^Chat work finished\./)
  assert.deepEqual(f.restarts, ['p-atlas'])
  f.hub.stop(swarm.id)
  await settleTasks()
})

test('reset gives up after three minutes of a dialog and returns the member without typing a task', async () => {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const swarm = f.start()
  f.tick()
  const before = f.typed.filter((t) => t.id === 'p-atlas').length
  f.hub.createTasks(swarm.id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
  await settleTasks()
  f.screenOverride.set('p-atlas', 'Do you trust this folder?')
  f.status.set('p-atlas', 'idle')
  f.tick(180_000)
  await settleTasks()
  const task = f.hub.tasksOf(swarm.id)[0]
  assert.equal(task.status, 'failed')
  assert.match(task.note!, /CLI did not start within 3 minutes/)
  assert.equal(task.workerId, undefined)
  assert.equal(f.typed.filter((t) => t.id === 'p-atlas').length, before)
  assert.equal(f.hub.memberStates().find((m) => m.name === 'Atlas')!.activity, 'idle')
  f.hub.stop(swarm.id)
})

test('reset allows an idle unknown screen after the blind timeout', async () => {
  const f = fixture(undefined, { blindBriefingMs: 45_000 }, { tasks: taskDeps() })
  const swarm = f.start()
  f.tick()
  f.hub.createTasks(swarm.id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
  await settleTasks()
  f.screenOverride.set('p-atlas', 'Unknown CLI screen')
  f.status.set('p-atlas', 'idle')
  f.tick(44_000)
  assert.ok(!f.typed.some((t) => t.text.startsWith('[swarm task')))
  f.tick(1000)
  await settleTasks()
  assert.ok(f.typed.some((t) => t.text.startsWith('[swarm task')))
  f.hub.stop(swarm.id)
  await settleTasks()
})

test('coordinator tools cancel by title/id or all queued, and retry with a note in the same worktree', async () => {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const swarm = f.start()
  f.tick()
  swarm.paused = true
  const handle = swarmToolHandler(() => f.hub)
  const call = (pane: string, name: string, args: Record<string, unknown>) => handle({} as MainContext, pane, name, args)
  const created = await call('p-lead', 'create_tasks', { tasks: [
    { title: 'A', execution: 'delegated', spec: 'x', files: ['1', '2', '3', '4', '5'] },
    { title: 'B', execution: 'delegated', spec: 'x', files: ['1', '2', '3', '4', '5', '6'], depends_on: ['A'] },
    { title: 'C', execution: 'delegated', spec: 'x' }
  ] })
  assert.doesNotMatch(created!.text, /WARNING/)
  assert.ok(created!.text.includes('B'))
  const [a, b, c] = f.hub.tasksOf(swarm.id)
  assert.equal((await call('p-atlas', 'cancel_tasks', { all_queued: true }))!.isError, true)
  assert.equal((await call('p-atlas', 'retry_task', { id: a.id }))!.isError, true)
  const status = (await call('p-atlas', 'task_status', {}))!.text
  assert.ok(status.includes(`${b.id} "B": queued by first free builder/frontend; waiting on ${a.id}`))
  assert.equal((await call('p-lead', 'cancel_tasks', { ids: ['A', 'missing'] }))!.isError, true)
  assert.equal(a.status, 'queued', 'all ids are validated before cancellation')
  const cancelled = await call('p-lead', 'cancel_tasks', { ids: ['A', c.id] })
  assert.ok(cancelled!.text.includes(a.id) && cancelled!.text.includes(c.id))
  assert.equal(a.status, 'cancelled')
  await call('p-lead', 'cancel_tasks', { all_queued: true })
  assert.equal(b.status, 'cancelled')
  await call('p-lead', 'retry_task', { id: a.id, note: 'Handle empty input.' })
  delete swarm.paused
  f.hub.pump()
  await settleTasks()
  f.status.set('p-atlas', 'idle'); f.tick()
  await settleTasks()
  assert.match(f.typed.at(-1)!.text, /Coordinator note for this retry: Handle empty input\./)
  const running = f.hub.tasksOf(swarm.id)[0]
  assert.equal(running.status, 'running')
  await call('p-lead', 'cancel_tasks', { ids: [running.id] })
  await settleTasks()
  assert.equal(running.status, 'cancelled')
  assert.equal(running.workerId, undefined)
  const lead = buildBriefing(swarm, swarm.members[0])
  assert.match(lead, /Own the whole request by default[\s\S]*record_integrated[\s\S]*integration and important user flows/)
  assert.match(SWARM_TOOLS.find((t) => t.name === 'create_tasks')!.description, /nothing auto-merges/)
  f.hub.stop(swarm.id)
})

test('MCP enforces Lead authority, records integrated evidence and persists quality with stale-code detection', async () => {
  let revision = 'product-v1'
  const f = fixture(undefined, undefined, { tasks: { ...taskDeps(), snapshot: async () => revision } })
  const swarm = f.start()
  f.tick()
  const handle = swarmToolHandler(() => f.hub)
  const call = async (pane: string, name: string, args: Record<string, unknown>) => (await handle({} as MainContext, pane, name, args))!
  const criteria = [{ id: 'flow', requirement: 'Save and resume retains state', status: 'unverified' }]
  assert.equal((await call('p-atlas', 'update_quality', { expected_version: 0, reason: 'Try to change direction', criteria })).isError, true)
  assert.equal((await call('p-lead', 'update_quality', { expected_version: 0, reason: 'Translate mission into observable save/resume behaviour.', criteria, max_parallel: 0 })).isError, undefined)
  const created = await call('p-lead', 'create_tasks', { tasks: [{ title: 'Save', spec: 'Implement save/resume.', execution: 'lead', acceptance: ['save and resume retains state'] }] })
  assert.equal(created.isError, undefined)
  const task = f.hub.tasksOf(swarm.id)[0]
  const inspected = JSON.parse((await call('p-lead', 'inspect_task', { id: task.id, integrated: true })).text)
  assert.equal(inspected.evidence.revision, revision)
  const decision = { id: task.id, expected_version: inspected.evidence.version, action: 'record_integrated', reason: 'Implemented directly and exercised the running save/resume flow.', revision,
    evidence: [{ criterion: 'save and resume retains state', evidence: 'src/save.ts; started app, saved, restarted, resumed; logs/e2e-save.txt' }] }
  assert.equal((await call('p-nova', 'decide_task', decision)).isError, true)
  const result = await call('p-lead', 'decide_task', decision)
  assert.equal(JSON.parse(result.text).status, 'done')
  assert.equal(f.restarts.length, 0, 'Lead context stays intact')
  const complete = { expected_version: 1, reason: 'Verified the integrated product journey.', revision, complete: true,
    criteria: [{ ...criteria[0], status: 'verified', evidence: 'logs/e2e-save.txt: saved state equals resumed state', revision }],
    integration: ['Open app -> change state -> save -> restart -> resume: state retained'], remaining: ['Mobile not exercised'], report: 'Save and resume verified. Mobile not exercised.' }
  assert.equal((await call('p-lead', 'update_quality', { ...complete, integration: [] })).isError, true)
  assert.equal((await call('p-lead', 'update_quality', complete)).isError, undefined)
  assert.equal(swarm.quality?.status, 'complete')
  assert.equal(swarm.quality?.history?.length, 1)
  assert.ok(f.hub.snapshot().messages.some((m) => m.to === 'user' && m.text.includes('Mobile not exercised')))
  const saved = structuredClone(f.hub.snapshot())
  const restored = fixture(saved, undefined, { tasks: taskDeps() }).hub.snapshot()
  assert.equal(restored.tasks![0].accepted?.by, 'Lead')
  assert.equal(restored.swarms[0].quality?.status, 'stale', 'restoring does not imply current verification')
  revision = 'product-v2'
  f.tick(11000)
  await settleTasks()
  assert.equal(swarm.quality?.status, 'stale')
  assert.equal((await call('p-lead', 'update_quality', complete)).isError, true, 'old decision cannot overwrite newer freshness state')
  assert.ok(f.hub.snapshot().messages.some((m) => m.from === 'Tasks' && /evidence is stale/.test(m.text)))
})

test('runtime requires one accountable Lead, with zero builders permitted', () => {
  const f = fixture()
  assert.throws(() => f.hub.start({ workspaceId: 'w', root: 'x', mission: 'x', members: [{ name: 'A', role: 'builder', paneId: 'a', agent: 'codex' }] }), /exactly one Lead/)
  assert.throws(() => f.hub.start({ workspaceId: 'w', root: 'x', mission: 'x', members: [
    { name: 'A', role: 'coordinator', paneId: 'a', agent: 'codex' }, { name: 'B', role: 'coordinator', paneId: 'b', agent: 'claude' }
  ] }), /exactly one Lead/)
  const s = f.hub.start({ workspaceId: 'w', root: 'x', mission: 'x', members: [{ name: 'A', role: 'coordinator', paneId: 'a', agent: 'codex' }] })
  assert.equal(s.members.length, 1)
})

test('stale pane launch, wrong membership and terminal dialogs cannot receive recovered work', () => {
  const f = fixture()
  const { id } = f.start()
  let startedAt = 41
  const g = fixture(structuredClone(f.hub.snapshot()), undefined, {
    info: paneId => ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt })
  })
  const bindings = new Set(['p-lead', 'p-nova'])
  const plan = g.hub.recovery(id, bindings)
  assert.equal(plan.sessions[1].attach, false)
  startedAt++
  assert.throws(() => g.hub.resume(id, plan, bindings), /changed/)
  g.screenOverride.set('p-lead', 'Do you trust this folder?')
  const next = g.hub.recovery(id, bindings)
  assert.equal(next.sessions[0].hold, 'Waiting for input')
  g.hub.resume(id, next, bindings)
  g.tick(100000)
  assert.deepEqual(g.typed, [])
})

async function interruptedBuilder() {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const { id } = f.start()
  f.tick()
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
  await settleTasks()
  const task = f.hub.tasksOf(id)[0]
  assert.equal(task.workerId, 'p-atlas')
  const snapshot = structuredClone(f.hub.snapshot())
  f.hub.stop(id)
  return { snapshot, id, task }
}

test('only a live busy or unready session blocks retry, including after another restart', async () => {
  const { id, task, snapshot } = await interruptedBuilder()
  for (const resumed of [true, false, undefined]) {
    const f = fixture(structuredClone(snapshot), undefined, { tasks: taskDeps(), resumed: () => resumed })
    f.status.set('p-atlas', 'working')
    f.hub.resume(id)
    const g = fixture(structuredClone(f.hub.snapshot()), undefined, { tasks: taskDeps(), resumed: () => resumed })
    g.status.set('p-atlas', 'waiting')
    const plan = g.hub.recovery(id)
    assert.deepEqual(plan.sessions[1].taskIds, [task.id])
    g.hub.resume(id, plan)
    for (const status of ['waiting', 'starting', 'working', 'idle'] as const) {
      g.status.set('p-atlas', status)
      g.screenOverride.set('p-atlas', 'Do you trust this folder?')
      assert.throws(() => g.hub.retryTask(id, task.id), /original session/)
    }
    g.screenOverride.set('p-atlas', '')
    assert.throws(() => g.hub.retryTask(id, task.id), /original session/)
    g.screenOverride.delete('p-atlas')
    g.tick()
    assert.deepEqual(g.restarts, [])
    assert.equal(g.hub.recovery(id).sessions[1].hold, undefined)
    g.hub.retryTask(id, task.id)
    assert.throws(() => g.hub.retryTask(id, task.id))
    await settleTasks()
    assert.deepEqual(g.restarts, ['p-atlas'])
    g.hub.stop(id)
  }
})

test('missing and exited panes do not veto a Lead retry', async () => {
  const { id, task, snapshot } = await interruptedBuilder()
  for (const missing of [true, false]) {
    const g = fixture(structuredClone(snapshot), undefined, { tasks: taskDeps() })
    if (missing) g.status.delete('p-atlas')
    else g.status.set('p-atlas', 'exited')
    g.hub.resume(id)
    g.hub.retryTask(id, task.id)
    assert.equal(g.hub.tasksOf(id)[0].status, 'queued')
    assert.deepEqual(g.restarts, [])
  }
})

test('a new process of the same pane remains a member and gets a fresh briefing once', () => {
  const f = fixture()
  const { id } = f.start()
  let startedAt = 1
  const g = fixture(structuredClone(f.hub.snapshot()), undefined, {
    resumed: () => startedAt === 1,
    info: paneId => ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt })
  })
  g.hub.resume(id)
  g.hub.send(id, 'user', 'Atlas', 'first')
  g.tick()
  g.hub.onStatus('p-atlas', 'exited')
  startedAt++
  g.hub.onStatus('p-atlas', 'idle')
  assert.equal(g.hub.findMember('p-atlas')?.swarm.id, id)
  g.hub.send(id, 'user', 'Atlas', 'second')
  g.tick()
  assert.equal(g.typed.filter(p => p.id === 'p-atlas' && /Build it[\s\S]*second/.test(p.text)).length, 1)
})

test('a second checked plan attaches late members once without replay to the others', () => {
  const f = fixture()
  const { id } = f.start()
  f.status.set('p-atlas', 'working')
  f.hub.send(id, 'user', 'Atlas', 'only this message')
  const g = fixture(structuredClone(f.hub.snapshot()))
  g.status.set('p-atlas', 'starting')
  const first = g.hub.recovery(id)
  g.hub.resume(id, first)
  g.status.set('p-atlas', 'idle')
  assert.throws(() => g.hub.resume(id, first))
  const next = g.hub.recovery(id)
  assert.deepEqual(next.sessions.filter(p => p.attach).map(p => p.paneId), ['p-atlas'])
  assert.equal(next.sessions[1].messageIds.length, 1)
  // A member that is already at work may change state meanwhile; one that is about to join may not.
  g.status.set('p-lead', 'waiting')
  assert.throws(() => g.hub.resume(id, { ...next, sessions: next.sessions.map(p => p.attach ? { ...p, startedAt: 1 } : p) }), /changed/)
  g.status.set('p-lead', 'idle')
  const seen = g.hub.recovery(id)
  g.status.set('p-lead', 'waiting')
  g.hub.resume(id, seen)
  g.status.set('p-lead', 'idle')
  assert.throws(() => g.hub.resume(id, next))
  g.tick()
  assert.deepEqual(g.typed.map(p => p.id), ['p-lead', 'p-atlas'])
})

test('only open questions inherited at restart hold dispatch and waiting tasks explain why', async () => {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const { id } = f.start()
  f.status.set('p-atlas', 'working')
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
  f.hub.send(id, 'Lead', 'user', 'QUESTION: Which syntax?')
  const g = fixture(structuredClone(f.hub.snapshot()), undefined, { tasks: taskDeps() })
  g.hub.resume(id)
  assert.match(g.hub.tasksOf(id)[0].note ?? '', /user/i)
  assert.equal(g.typed.length, 0)
  g.hub.send(id, 'Nova', 'user', 'QUESTION: A later one?')
  g.hub.send(id, 'user', 'Lead', 'Use the short form.')
  await settleTasks()
  assert.match(g.typed[0].text, /Build it[\s\S]*Which syntax[\s\S]*short form/)
  assert.deepEqual(g.restarts, ['p-atlas'])
  g.hub.stop(id)
})

test('a crash after the delivery checkpoint cannot repeat a paste, even in a partial broadcast', () => {
  let checkpoint: SwarmSnapshot | undefined
  const f = fixture(undefined, undefined, { checkpoint: snapshot => { checkpoint = structuredClone(snapshot) } })
  const { id } = f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  f.hub.send(id, 'user', 'all', 'type only once')
  assert.ok(checkpoint)
  const r = fixture(checkpoint)
  const plan = r.hub.recovery(id)
  assert.deepEqual(plan.sessions.map(p => p.messageIds.length), [0, 1, 0])
  r.hub.resume(id, plan)
  r.tick()
  assert.deepEqual(r.typed.filter(p => p.text.includes('type only once')).map(p => p.id), ['p-atlas'])
})

test('user messages queued before a budget pause stay on hold until the budget is explicitly cleared', () => {
  const f = fixture()
  const team = f.start()
  f.status.set('p-atlas', 'working')
  f.hub.send(team.id, 'user', 'Atlas', 'pending request')
  team.paused = true
  const g = fixture(structuredClone(f.hub.snapshot()))
  const plan = g.hub.recovery(team.id)
  assert.equal(plan.sessions[1].held, 1)
  g.hub.resume(team.id, plan)
  g.tick()
  assert.equal(g.typed.length, 0)
  g.hub.setBudget(team.id, null)
  g.tick()
  // The Lead's restart notice waited as well. Without it the team would stay idle after the budget was raised.
  assert.deepEqual(g.typed.map(p => p.id), ['p-lead', 'p-atlas'])
  assert.match(g.typed[1].text, /pending request/)
})

test('recorded spending survives restart, including a second restart with no live usage yet', () => {
  const f = fixture()
  const { id } = f.start()
  f.usages.set('p-atlas', spent(8))
  f.hub.setBudget(id, { usd: 7 })
  const g = fixture(structuredClone(f.hub.snapshot()))
  g.hub.resume(id)
  g.hub.setBudget(id, { usd: 7 })
  assert.equal(g.hub.getSwarm(id)?.paused, true)
  const h = fixture(structuredClone(g.hub.snapshot()), undefined, { resumed: () => false })
  h.hub.resume(id)
  h.usages.set('p-atlas', spent(1))
  assert.equal(h.hub.memberStates().find(m => m.paneId === 'p-atlas')?.usage?.usd, 9)
  h.hub.setBudget(id, { usd: 8.5 })
  assert.equal(h.hub.getSwarm(id)?.paused, true)
})

test('work given to another member is not typed when the interrupted one is at work again meanwhile', async () => {
  const { id, task, snapshot } = await interruptedBuilder()
  const g = fixture(structuredClone(snapshot), undefined, { tasks: taskDeps() })
  g.hub.resume(id)
  g.tick()
  await g.hub.decideTask(id, 'Lead', { id: task.id, action: 'revise', assignee: 'Nova', reason: 'Atlas is gone', expected_version: g.hub.tasksOf(id)[0].version! })
  await settleTasks()
  assert.deepEqual(g.restarts, ['p-nova'])
  g.status.set('p-atlas', 'working')
  g.status.set('p-nova', 'idle')
  g.tick()
  await settleTasks()
  assert.equal(g.typed.filter(p => p.text.startsWith('[swarm task')).length, 0)
  assert.match(g.hub.tasksOf(id)[0].note ?? '', /original session/)
  g.status.set('p-atlas', 'idle')
  g.hub.retryTask(id, task.id)
  await settleTasks()
  g.status.set('p-nova', 'idle')
  g.tick()
  await settleTasks()
  assert.deepEqual(g.typed.filter(p => p.text.startsWith('[swarm task')).map(p => p.id), ['p-nova'])
  g.hub.stop(id)
})

test('a terminal prompt at Resume does not hide that a decision of the user is still open', () => {
  const f = fixture()
  const { id } = f.start()
  f.hub.send(id, 'Lead', 'user', 'QUESTION: Which syntax?')
  const g = fixture(structuredClone(f.hub.snapshot()))
  g.screenOverride.set('p-lead', 'Do you trust this folder?')
  const plan = g.hub.recovery(id)
  assert.equal(plan.sessions[0].hold, 'Waiting for input')
  g.hub.resume(id, plan)
  g.screenOverride.delete('p-lead')
  g.tick(60_000)
  assert.equal(g.typed.length, 0)
  g.hub.send(id, 'user', 'Lead', 'Use the short form.')
  g.tick()
  assert.equal(g.typed.length, 1)
  assert.match(g.typed[0].text, /Build it[\s\S]*Which syntax[\s\S]*short form/)
})

test('messages waiting for a terminal are typed once after its CLI was started again', () => {
  let startedAt = 1
  const f = fixture(undefined, undefined, { info: paneId => ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: paneId === 'p-atlas' ? startedAt : 1 }) })
  const { id } = f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  f.hub.send(id, 'Lead', 'Atlas', 'Wire the parser please.')
  f.status.set('p-atlas', 'exited')
  f.hub.onStatus('p-atlas', 'exited')
  f.tick()
  assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.activity, 'left', 'the dead process is not adopted')
  startedAt = 2
  f.status.set('p-atlas', 'idle')
  f.hub.onStatus('p-atlas', 'idle')
  f.tick()
  f.tick()
  assert.equal(f.typed.filter(p => p.id === 'p-atlas' && p.text.includes('Wire the parser')).length, 1)
})

test('a member whose CLI ends and starts again during a task is back in the team afterwards', async () => {
  // Before or after the task noticed the exit, and with or without a start time while the terminal is down.
  for (const early of [true, false]) for (const gone of [true, false]) {
    let startedAt = 1
    let down = false
    const f = fixture(undefined, undefined, { tasks: taskDeps(), info: paneId => paneId !== 'p-atlas' ? { agent: 'claude', cwd: 'D:/x', startedAt: 1 }
      : down && gone ? undefined : { agent: 'codex', cwd: 'D:/x', startedAt } })
    const { id } = f.start()
    f.tick()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
    await settleTasks()
    f.status.set('p-atlas', 'idle')
    f.tick()
    await settleTasks()
    down = true
    f.status.set('p-atlas', 'exited')
    f.hub.onStatus('p-atlas', 'exited')
    const back = (): void => {
      down = false
      startedAt++
      f.status.set('p-atlas', 'starting')
      f.hub.onStatus('p-atlas', 'starting')
    }
    if (early) back()
    f.tick()
    await settleTasks()
    if (!early) back()
    f.status.set('p-atlas', 'idle')
    f.hub.onStatus('p-atlas', 'idle')
    await settleTasks()
    assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.activity, 'idle', `early ${early}, gone ${gone}`)
    f.hub.send(id, 'user', 'Atlas', 'Are you back?')
    f.tick()
    assert.equal(f.typed.filter(p => p.id === 'p-atlas' && p.text.includes('Are you back?')).length, 1)
    f.hub.stop(id)
    await settleTasks()
  }
})

test('spending never drops when a CLI ends: a new session adds to it, a resumed one is not counted again', () => {
  let startedAt = 1
  let resumed: boolean | undefined = false
  const f = fixture(undefined, undefined, {
    resumed: () => resumed,
    info: paneId => ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: paneId === 'p-atlas' ? startedAt : 1 })
  })
  const { id } = f.start()
  const usd = (): number => Math.round(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.usd! * 100) / 100
  const exit = (): void => {
    f.usages.delete('p-atlas')
    f.status.set('p-atlas', 'exited')
    f.hub.onStatus('p-atlas', 'exited')
  }
  const back = (again: boolean): void => {
    startedAt++
    resumed = again
    f.status.set('p-atlas', 'idle')
    f.hub.onStatus('p-atlas', 'idle')
  }
  f.usages.set('p-atlas', spent(8, { quota: { primary: { usedPercent: 60, resetsAt: 5, windowMinutes: 300 } } } as Partial<PaneUsage>))
  assert.equal(usd(), 8)
  f.hub.setBudget(id, { usd: 7 })
  exit()
  assert.equal(usd(), 8)
  assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.quota5h, undefined, 'a limit is only known while its CLI reports it')
  f.hub.setBudget(id, { usd: 7.5 })
  assert.equal(f.hub.getSwarm(id)!.paused, true)
  // The transcript of the ended process is read once more: still the same use.
  f.usages.set('p-atlas', spent(8))
  assert.equal(usd(), 8)
  f.usages.delete('p-atlas')
  assert.equal(usd(), 8)
  back(false)
  f.usages.set('p-atlas', spent(1))
  assert.equal(usd(), 9)
  exit()
  back(true)
  f.usages.set('p-atlas', spent(1))
  assert.equal(usd(), 9)
  f.usages.set('p-atlas', spent(1.5, { totals: { ...emptyTotals(), requests: 4, output: 75_000 } }))
  assert.equal(usd(), 9.5)
  assert.equal(fixture(structuredClone(f.hub.snapshot())).hub.memberStates().find(m => m.name === 'Atlas')!.usage!.usd, 9.5)
})

test('a task keeps the use of a worker whose CLI ended before the task did', async () => {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const { id } = f.start()
  f.tick()
  f.usages.set('p-atlas', spent(1))
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Fix it.' }])
  await settleTasks()
  f.status.set('p-atlas', 'idle')
  f.tick()
  await settleTasks()
  f.usages.set('p-atlas', spent(3, { totals: { ...emptyTotals(), requests: 9, output: 150_000 } }))
  f.tick()
  f.usages.delete('p-atlas')
  f.status.set('p-atlas', 'exited')
  f.hub.onStatus('p-atlas', 'exited')
  f.tick()
  await settleTasks()
  const task = f.hub.tasksOf(id)[0]
  assert.equal(task.status, 'failed')
  assert.equal(task.usage?.requests, 6)
})

test('a budget reached by the last turn stops the next teammate message, not the one after it', () => {
  const f = fixture()
  const { id } = f.start()
  f.tick()
  f.hub.setBudget(id, { usd: 7 })
  f.status.set('p-atlas', 'working')
  f.hub.send(id, 'Lead', 'Atlas', 'Wire the parser please.')
  f.usages.set('p-atlas', spent(8))
  f.status.set('p-atlas', 'idle')
  f.tick()
  assert.equal(f.hub.getSwarm(id)!.paused, true)
  assert.equal(f.typed.filter(p => p.id === 'p-atlas').length, 0)
})

test('the user can answer a member whose terminal is not back yet, and it gets question and answer once', () => {
  for (const to of ['Atlas', 'all']) {
    const f = fixture()
    const { id } = f.start()
    f.tick()
    f.hub.send(id, 'Atlas', 'user', 'QUESTION: Which port?')
    let g = fixture(structuredClone(f.hub.snapshot()))
    g.status.delete('p-atlas')
    g.hub.resume(id)
    g.tick()
    assert.equal(g.typed.length, 0, 'the open question holds the team')
    assert.throws(() => g.hub.send(id, 'Nova', 'Atlas', 'Are you there?'), /has exited/)
    const answer = g.hub.send(id, 'user', to, 'Use 8080.')
    assert.ok(answer.pendingPaneIds!.includes('p-atlas'))
    g.tick()
    assert.ok(g.typed.some(p => p.id === 'p-lead'), 'the answer releases the others')
    assert.equal(answer.delivered, false)
    // The answer also waits through another restart of the app.
    for (const restart of [false, true]) {
      const h = fixture(structuredClone(g.hub.snapshot()))
      if (!restart) h.status.delete('p-atlas')
      h.hub.resume(id)
      h.tick()
      assert.equal(h.typed.filter(p => p.id === 'p-atlas').length, restart ? 1 : 0)
    }
    g.status.set('p-atlas', 'idle')
    const plan = g.hub.recovery(id)
    assert.equal(plan.sessions[1].messageIds.length, 1)
    g.hub.resume(id, plan)
    g.tick()
    g.tick()
    const got = g.typed.filter(p => p.id === 'p-atlas')
    assert.equal(got.length, 1)
    assert.match(got[0].text, /Which port\?[\s\S]*Use 8080\./)
    assert.equal(answer.delivered, true)
    if (to === 'all') assert.equal(g.typed.filter(p => p.id === 'p-nova' && p.text.includes('8080')).length, 1)
  }
})

test('a terminal of an earlier interruption still blocks its task and is named in the recovery plan', () => {
  const f = fixture(undefined, undefined, { tasks: taskDeps() })
  const { id } = f.start()
  f.tick()
  const saved = structuredClone(f.hub.snapshot())
  const base = { swarmId: id, spec: 'Fix it.', acceptance: [], files: [], checks: [], dependsOn: [], createdBy: 'Lead', createdAt: 1, updatedAt: 1, attempts: 0, version: 2 }
  saved.tasks = [{ ...base, agent: 'codex', id: 't1', title: 'Parser', status: 'failed', interruption: { phase: 'running', workerId: 'p-nova', earlier: ['p-atlas'] } }]
  const g = fixture(saved, undefined, { tasks: taskDeps() })
  g.status.set('p-atlas', 'working')
  assert.deepEqual(g.hub.recovery(id).sessions.map((s) => [s.paneId, s.taskIds]), [['p-lead', []], ['p-atlas', ['t1']], ['p-nova', ['t1']]])
  g.hub.resume(id)
  assert.throws(() => g.hub.retryTask(id, 't1'), /original session/)
  g.status.set('p-atlas', 'idle')
  g.hub.retryTask(id, 't1')
})

test('spending adds up when a process is replaced without an exit in between', () => {
  let startedAt = 1
  let resumed: boolean | undefined = false
  const f = fixture(undefined, undefined, {
    resumed: () => resumed,
    info: paneId => ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: paneId === 'p-atlas' ? startedAt : 1 })
  })
  f.start()
  const usd = (): number => Math.round(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.usd! * 100) / 100
  f.usages.set('p-atlas', spent(8))
  assert.equal(usd(), 8)
  startedAt++
  // The old reading is still there for a moment, then the new conversation starts from zero, with as many requests.
  assert.equal(usd(), 8)
  f.usages.set('p-atlas', spent(1))
  assert.equal(usd(), 9)
  f.usages.set('p-atlas', spent(2, { totals: { ...emptyTotals(), requests: 5, output: 100_000 } }))
  assert.equal(usd(), 10)
  // The same conversation resumed in a new process goes on from where it was.
  startedAt++
  resumed = true
  assert.equal(usd(), 10)
  f.usages.set('p-atlas', spent(3, { totals: { ...emptyTotals(), requests: 6, output: 150_000 } }))
  assert.equal(usd(), 11)
  // Without a new process a lower reading is not a new session.
  f.usages.set('p-atlas', spent(1))
  assert.equal(usd(), 11)
})

test('a cheaper model after a restart of the CLI reprices the session but does not count it twice', () => {
  let startedAt = 1
  const f = fixture(undefined, undefined, { resumed: () => false, info: () => ({ agent: 'claude', cwd: 'D:/x', startedAt }) })
  const { id } = f.start()
  f.hub.setBudget(id, { usd: 12 })
  const use = (): (number | undefined)[] => {
    const u = f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!
    return [u.requests, u.output, Math.round(u.usd! * 100) / 100]
  }
  f.usages.set('p-atlas', spent(8))
  assert.deepEqual(use(), [3, 400_000, 8])
  startedAt++
  // The transcript goes on, so its numbers do too. Only the estimated price falls.
  f.usages.set('p-atlas', { ...spent(9), model: 'claude-sonnet-5-5', totals: { ...emptyTotals(), requests: 4, output: 450_000 } })
  assert.deepEqual(use(), [4, 450_000, 8])
  f.tick()
  assert.equal(!!f.hub.getSwarm(id)!.paused, false)
})

/** What Codex reports first: its plan limits, before any use is known. */
const limitsOnly = (): PaneUsage => ({
  agent: 'codex', context: 0, contextAt: 0, totals: emptyTotals(),
  quota: { primary: { usedPercent: 20, resetsAt: 5, windowMinutes: 300 }, at: 1 }
})

for (const resumed of [true, false, undefined]) test(`a first report with only plan limits is not a starting point for spending (${resumed === undefined ? 'unknown' : resumed ? 'resumed' : 'new'} session)`, () => {
  let startedAt = 1
  let session: boolean | undefined = resumed
  const deps = {
    resumed: () => session,
    info: (paneId: string) => ({ agent: paneId === 'p-atlas' ? 'codex' as const : 'claude' as const, cwd: 'D:/x', startedAt: paneId === 'p-atlas' ? startedAt : 1 })
  }
  const before = fixture()
  const { id } = before.start()
  before.usages.set('p-atlas', spent(8))
  before.hub.setBudget(id, { usd: 30 })
  before.tick()
  const f = fixture(structuredClone(before.hub.snapshot()), undefined, deps)
  f.hub.resume(id)
  const use = (): (number | undefined)[] => {
    f.tick()
    const u = f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!
    return [u.requests, u.output, Math.round(u.usd! * 100) / 100]
  }
  const added = resumed === false ? 1 : 0
  f.usages.set('p-atlas', limitsOnly())
  assert.deepEqual(use(), [3, 400_000, 8])
  assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.quota5h, 20)
  assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.model, 'claude-opus-5-5', 'what is known about the member stays')
  // The transcript of a resumed session repeats the old use; a new one has its own.
  f.usages.set('p-atlas', spent(8))
  assert.deepEqual(use(), [3 + 3 * added, 400_000 + 400_000 * added, 8 + 8 * added])
  // The same when a process is replaced without an exit.
  startedAt++
  f.usages.set('p-atlas', limitsOnly())
  assert.deepEqual(use(), [3 + 3 * added, 400_000 + 400_000 * added, 8 + 8 * added])
  f.usages.set('p-atlas', spent(9, { totals: { ...emptyTotals(), requests: 4, output: 450_000 } }))
  // The old conversation went on, or a new one began that is already longer than the last.
  assert.deepEqual(use(), resumed === false ? [10, 1_250_000, 25] : [4, 450_000, 9])
  assert.equal(!!f.hub.getSwarm(id)!.paused, false)
})

test('a resumed session whose model is named later is not charged for its old use again', () => {
  const before = fixture()
  const { id } = before.start()
  before.usages.set('p-atlas', spent(8))
  before.hub.setBudget(id, { usd: 12 })
  before.tick()
  const f = fixture(structuredClone(before.hub.snapshot()), undefined, { resumed: () => true })
  f.hub.resume(id)
  const usd = (): number => {
    f.tick()
    return Math.round(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.usd! * 100) / 100
  }
  f.usages.set('p-atlas', spent(8, { model: undefined }))
  assert.equal(usd(), 8)
  f.usages.set('p-atlas', spent(8))
  assert.equal(usd(), 8)
  // Only what came after the restart is added, at the price of the model that is used now.
  f.usages.set('p-atlas', spent(9, { totals: { ...emptyTotals(), requests: 4, output: 450_000 } }))
  assert.equal(usd(), 9)
  f.usages.set('p-atlas', { ...spent(9), model: 'claude-sonnet-5-5', totals: { ...emptyTotals(), requests: 6, output: 700_000 } })
  assert.equal(usd(), 11)
  assert.equal(!!f.hub.getSwarm(id)!.paused, false)
})

test('a Lead whose CLI starts anew while the budget is spent is briefed with the next message of the user or after the pause', () => {
  for (const wake of ['message', 'budget'] as const) {
    let startedAt = 1
    const f = fixture(undefined, undefined, { resumed: () => false, info: paneId => ({ agent: 'claude', cwd: 'D:/x', startedAt: paneId === 'p-lead' ? startedAt : 1 }) })
    const { id } = f.start()
    f.tick()
    f.usages.set('p-atlas', spent(8))
    f.hub.setBudget(id, { usd: 1 })
    f.tick(60_000)
    assert.equal(f.hub.getSwarm(id)!.paused, true)
    f.typed.length = 0
    startedAt++
    f.hub.onStatus('p-lead', 'idle')
    f.tick(60_000)
    f.tick(60_000)
    assert.equal(f.typed.length, 0, 'the pause holds')
    if (wake === 'message') f.hub.send(id, 'user', 'Lead', 'please go on')
    else f.hub.setBudget(id, null)
    f.tick(60_000)
    f.tick(60_000)
    const lead = f.typed.filter(p => p.id === 'p-lead')
    assert.equal(lead.length, 1)
    assert.match(lead[0].text, /You are "Lead", the Coordinator/)
    assert.equal(/please go on/.test(lead[0].text), wake === 'message')
  }
})

test('a Lead whose CLI starts anew just as the budget runs out is not briefed before the user goes on', () => {
  let startedAt = 1
  const f = fixture(undefined, undefined, { resumed: () => false, info: paneId => ({ agent: 'claude', cwd: 'D:/x', startedAt: paneId === 'p-lead' ? startedAt : 1 }) })
  const { id } = f.start()
  f.tick()
  f.hub.setBudget(id, { usd: 5 })
  f.tick(60_000)
  assert.equal(!!f.hub.getSwarm(id)!.paused, false)
  f.typed.length = 0
  // The new reading is there, but nobody has compared it with the budget yet.
  f.usages.set('p-atlas', spent(8))
  startedAt++
  f.hub.onStatus('p-lead', 'idle')
  f.tick(60_000)
  assert.equal(f.hub.getSwarm(id)!.paused, true)
  assert.equal(f.typed.length, 0)
  f.hub.setBudget(id, null)
  f.tick(60_000)
  assert.deepEqual(f.typed.map(p => p.id), ['p-lead'])
})

test('what a CLI used since the last look is counted when it ends', () => {
  const f = fixture()
  const { id } = f.start()
  f.hub.setBudget(id, { usd: 9 })
  f.usages.set('p-atlas', spent(8))
  f.tick()
  assert.equal(!!f.hub.getSwarm(id)!.paused, false)
  f.usages.set('p-atlas', spent(10, { totals: { ...emptyTotals(), requests: 9, output: 500_000 } }))
  f.status.set('p-atlas', 'exited')
  f.hub.onStatus('p-atlas', 'exited')
  f.usages.delete('p-atlas')
  f.tick()
  assert.equal(f.hub.memberStates().find(m => m.name === 'Atlas')!.usage!.usd, 10)
  assert.equal(f.hub.getSwarm(id)!.paused, true)
})

test('an answer to a member whose CLI ended after Resume waits for it, and its new session gets the question too', () => {
  for (const to of ['Atlas', 'all']) for (const before of [true, false]) {
    let startedAt = 1
    const info = (paneId: string): { agent: 'codex' | 'claude'; cwd: string; startedAt: number } =>
      ({ agent: paneId === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: paneId === 'p-atlas' ? startedAt : 1 })
    const f = fixture(undefined, undefined, { info })
    const { id } = f.start()
    f.tick()
    if (before) f.hub.send(id, 'Atlas', 'user', 'QUESTION: Which port?')
    const g = fixture(structuredClone(f.hub.snapshot()), undefined, { info, resumed: () => startedAt === 1 })
    g.hub.resume(id)
    g.tick()
    if (!before) g.hub.send(id, 'Atlas', 'user', 'QUESTION: Which port?')
    g.status.set('p-atlas', 'exited')
    g.hub.onStatus('p-atlas', 'exited')
    assert.throws(() => g.hub.send(id, 'Nova', 'Atlas', 'Are you there?'), /has exited/)
    const answer = g.hub.send(id, 'user', to, 'Use 8080.')
    assert.ok(answer.pendingPaneIds!.includes('p-atlas'))
    g.tick()
    assert.equal(g.typed.filter(p => p.id === 'p-atlas').length, 0)
    startedAt = 2
    g.status.set('p-atlas', 'idle')
    g.hub.onStatus('p-atlas', 'idle')
    g.tick()
    g.tick()
    const got = g.typed.filter(p => p.id === 'p-atlas')
    assert.equal(got.length, 1, `${to}, asked before the restart ${before}`)
    assert.match(got[0].text, /Which port\?[\s\S]*Use 8080\./)
    assert.equal(answer.delivered, true)
  }
})

test('nobody can be written to in a terminal that was closed for good', () => {
  const f = fixture()
  const { id } = f.start()
  f.tick()
  const g = fixture(structuredClone(f.hub.snapshot()))
  g.hub.resume(id)
  g.tick()
  g.status.delete('p-atlas')
  g.hub.onStatus('p-atlas', 'exited')
  assert.throws(() => g.hub.send(id, 'user', 'Atlas', 'Hello?'), /has exited/)
})

for (const denied of ['p-atlas', 'p-nova', undefined]) {
  test(`receipt probe: ${denied ?? 'control'} cannot substitute welcome text for a task answer`, async () => {
    let checks = 0
    const enters: string[] = [], reads: string[] = [], attempts: string[] = []
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [{ command: 'npm test', exitCode: 0, durationMs: 1, output: '' }] }
      } },
      sendPrompt(id, text, cb) {
        if (!/^\[swarm (task|review) /.test(text)) return cb?.(true)
        attempts.push(id)
        if (id !== denied) enters.push(id)
        cb?.(id !== denied)
      },
      answer: async id => {
        if (id === 'p-lead') return
        reads.push(id)
        if (enters.includes(id)) return id === 'p-atlas' ? 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass\nNOTES: none' : 'APPROVED\nVerified'
      }
    })
    const { id } = f.start()
    f.tick()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write parser.', checks: ['npm test'], requestReview: true }])
    const task = () => f.hub.tasksOf(id)[0]
    await settleTasks()
    for (const pane of ['p-atlas', 'p-nova']) {
      f.status.set(pane, 'idle'); f.tick(); await settleTasks()
      if (denied === pane) break
      f.status.set(pane, 'working'); f.tick()
      f.status.set(pane, 'idle'); f.tick(11000); await settleTasks()
    }
    f.tick(29000); await settleTasks()
    const before = task().status
    f.tick(2000); await settleTasks()
    assert.equal(checks, denied === 'p-atlas' ? 0 : 1)
    assert.equal(task().status, before)
    assert.deepEqual(attempts, denied === 'p-atlas' ? ['p-atlas'] : ['p-atlas', 'p-nova'])
    assert.deepEqual(enters, attempts.filter(p => p !== denied))
    assert.deepEqual(reads, enters)
    assert.equal(task().summary?.startsWith('RESULT: done'), denied === 'p-atlas' ? undefined : true)
    assert.equal(task().review?.status, denied ? undefined : 'valid')
    assert.equal(task().status, denied === 'p-atlas' ? 'running' : denied === 'p-nova' ? 'reviewing' : 'awaiting_lead')
    if (denied) assert.match(f.hub.memberStates().find(m => m.paneId === denied)?.hold?.text ?? '', /input|Enter/i)
    f.hub.stop(id)
  })
}

test('receipt probe: Lead denied Enter stays unconfirmed through two reloads without a replay', () => {
  const attempts: boolean[] = []
  const sendPrompt: SwarmDeps['sendPrompt'] = (_, text, cb) => {
    if (!text.includes('followup-123')) return cb?.(true)
    attempts.push(false)
    cb?.(attempts.at(-1)!)
  }
  let f = fixture(undefined, undefined, { sendPrompt })
  const { id } = f.start()
  f.tick(15000)
  const msg = f.hub.send(id, 'user', 'Lead', 'followup-123')
  f.tick(31000)
  assert.equal(msg.delivered, false)
  assert.equal(msg.status, 'unconfirmed')
  assert.equal(msg.deliveries?.['p-lead'].state, 'unsent')
  for (let i = 0; i < 2; i++) {
    f = fixture(structuredClone(f.hub.snapshot()), undefined, { sendPrompt })
    const plan = f.hub.recovery(id)
    assert.deepEqual(plan.sessions.find(s => s.paneId === 'p-lead')?.checkIds, [msg.id])
    f.hub.resume(id, plan)
    f.tick(181000)
    assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 0)
    assert.equal(f.hub.snapshot().messages.find(m => m.id === msg.id)?.delivered, false)
  }
  assert.deepEqual(attempts, [false])
})
test('late receipt settles from Enter, duplicates and callbacks of superseded attempts do nothing', async () => {
  const calls: OnSubmit[] = []
  const reads: number[] = []
  const f = fixture(undefined, undefined, {
    sendPrompt(id, _, cb, options) {
      assert.equal(options?.requireEmptyInput, true)
      if (id === 'p-lead') return cb?.(true)
      calls.push(cb!)
    },
    answer: async (_, since) => { reads.push(since); return 'A late answer.' }
  })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'slow paste')
  f.tick(60000)
  assert.equal(m.deliveries?.['p-atlas'].state, 'sending')
  assert.equal(m.delivered, false)
  const entered = f.now()
  calls[0](true); calls[0](false); calls[0](true)
  f.tick(999); await settleTasks()
  assert.deepEqual(reads, [])
  assert.equal(m.deliveries?.['p-atlas'].state, 'sent')
  f.tick(1); await settleTasks()
  assert.deepEqual(reads, [entered])
  assert.equal(m.deliveries?.['p-atlas'].state, 'answered')
  const next = f.hub.send(id, 'user', 'Atlas', 'no callback')
  const initialMark = next.deliveries?.['p-atlas'].mark
  assert.ok(initialMark)
  f.tick(179999)
  assert.equal(next.deliveries?.['p-atlas'].state, 'sending')
  f.tick(1)
  assert.equal(next.deliveries?.['p-atlas'].state, 'unknown')
  assert.equal(f.hub.memberStates()[1].checks, 1)
  f.hub.resend(id, next.id, 'p-atlas')
  assert.equal(calls.length, 3)
  assert.notEqual(next.deliveries?.['p-atlas'].mark, initialMark)
  calls[0](true); calls[1](true)
  assert.equal(next.deliveries?.['p-atlas'].state, 'sending')
  calls[2](false); calls[2](true, 'manual'); calls[2](true, 'manual')
  f.tick(); await settleTasks()
  assert.equal(next.deliveries?.['p-atlas'].state, 'answered')
  assert.equal(next.deliveries?.['p-atlas'].attempts, 2)
  assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 2)
})

test('a matching open transcript blocks commentary, closed transcript wins even before the receipt', () => {
  let record: TurnRecord | undefined, prompt = ''
  let submit!: OnSubmit
  const f = fixture(undefined, undefined, {
    turnRecord: pane => pane === 'p-atlas' ? record : undefined,
    sendPrompt(pane, text, cb) {
      if (pane !== 'p-atlas') return cb?.(true)
      submit = cb!
      prompt = text
    }
  })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'test transcript')
  record = { startedAt: f.now(), prompt: 'another request', open: false, answer: 'wrong turn' }
  f.tick()
  assert.equal(m.delivered, false)
  record = { startedAt: f.now(), prompt, open: true }
  f.screenOverride.set('p-atlas', '• I will read the code now.\n› Ask Codex to do anything\n? for shortcuts')
  f.tick(31000); f.tick()
  assert.equal(m.deliveries?.['p-atlas'].state, 'working')
  assert.equal(f.memorized.length, 0)
  record = { ...record, open: false, answer: 'Final response.' }
  f.tick()
  submit(false, 'in_input')
  assert.equal(m.status, 'answered')
  assert.deepEqual(f.memorized, ['Atlas: Final response.'])
  assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 1)
})

test('checkpoint failure prevents terminal contact, not_pasted retries safely after the draft clears', () => {
  let fail = true, pastes = 0, draft = false
  const states: string[] = []
  const f = fixture(undefined, undefined, {
    journal() {}, // fail only the pre-paste checkpoint, after durable admission
    checkpoint(snapshot) {
      const m = snapshot.messages[0]
      if (!m) return
      states.push(m.deliveries!['p-atlas'].state)
      assert.deepEqual(m.pendingPaneIds, [])
      if (fail) throw Error('disk')
    },
    composer: id => ({ kind: id === 'p-atlas' && draft ? 'draft' : 'empty' }),
    sendPrompt(id, _, cb) {
      if (id !== 'p-atlas') return cb?.(true)
      pastes++
      cb?.(pastes > 1, pastes === 1 ? 'not_pasted' : 'entered')
    }
  })
  const { id } = f.start()
  const m = f.hub.send(id, 'Lead', 'Atlas', 'checkpoint')
  assert.equal(pastes, 0)
  assert.equal(m.status, 'queued')
  assert.equal(f.hub.memberStates()[1].hold?.kind, 'save')
  fail = false
  f.tick(5000)
  assert.equal(m.status, 'queued')
  draft = true
  f.tick(60000)
  assert.equal(f.hub.memberStates()[1].hold?.kind, 'draft')
  assert.equal(pastes, 1)
  draft = false
  f.tick()
  assert.deepEqual(states, ['sending', 'sending', 'sending'])
  assert.equal(pastes, 2)
  assert.equal(m.deliveries?.['p-atlas'].attempts, 1)
  assert.equal(f.hub.memberStates()[1].hold, undefined)
})

test('a partial broadcast can be retried or dismissed by recipient only', () => {
  const attempts: string[] = []
  const f = fixture(undefined, undefined, {
    sendPrompt(pane, text, cb) {
      if (!text.includes('broadcast token')) return cb?.(true)
      attempts.push(pane)
      cb?.(pane === 'p-lead' || attempts.length > 3)
    }
  })
  const { id } = f.start()
  f.tick()
  const m = f.hub.send(id, 'user', 'all', 'broadcast token')
  f.hub.send(id, 'Lead', 'user', 'Leader response')
  assert.deepEqual(Object.values(m.deliveries!).map(d => d.state), ['answered', 'unsent', 'unsent'])
  assert.throws(() => f.hub.resend(id, m.id, 'p-lead'))
  f.hub.resend(id, m.id, 'p-atlas')
  f.hub.settle(id, m.id, 'p-nova', false)
  assert.throws(() => f.hub.settle(id, m.id, 'p-nova', true))
  assert.deepEqual(attempts, ['p-lead', 'p-atlas', 'p-nova', 'p-atlas'])
  assert.deepEqual(Object.values(m.deliveries!).map(d => d.state), ['answered', 'sent', 'dropped'])
  assert.equal(m.status, 'delivered')
  f.tick(31000)
  assert.equal(m.deliveries?.['p-atlas'].state, 'silent')
  f.hub.send(id, 'Atlas', 'user', 'late reply')
  assert.equal(m.deliveries?.['p-atlas'].state, 'answered')
  assert.equal(m.deliveries?.['p-nova'].state, 'dropped')
})

test('499, 500, 501 settled messages preserve queued work and an open user question across restarts', () => {
  const f = fixture()
  const { id } = f.start()
  f.status.set('p-atlas', 'working')
  const queued = f.hub.send(id, 'Lead', 'Atlas', 'survive history')
  const question = f.hub.send(id, 'Nova', 'user', 'QUESTION: Which branch?')
  for (let n = 1; n <= 501; n++) {
    f.hub.send(id, 'Lead', 'user', 'history ' + n)
    if (n < 499) continue
    const r = fixture(structuredClone(f.hub.snapshot()))
    const snapshot = r.hub.snapshot()
    assert.equal(snapshot.messages.length, Math.min(n, 500) + 2)
    assert.equal(snapshot.messages.at(-1)?.seq, n + 2)
    assert.deepEqual(r.hub.recovery(id).questions, [question.id])
    assert.deepEqual(snapshot.messages.find(m => m.id === queued.id)?.pendingPaneIds, ['p-atlas'])
    r.hub.resume(id)
    r.hub.send(id, 'user', 'Nova', 'main')
    r.tick()
    assert.equal(r.typed.filter(t => t.text.includes('survive history')).length, 1)
  }
})
test('refusal is atomic across recipients and gist reads select only the requested sequence', async () => {
  const f = fixture()
  const { id } = f.start()
  f.status.set('p-nova', 'working')
  const all = Array.from({ length: 250 }, (_, n) => f.hub.send(id, 'Lead', 'Nova', 'long full report ' + n + ' ' + 'x'.repeat(1400)))
  const handle = swarmToolHandler(() => f.hub)
  const call = (pane: string, name: string, args: Record<string, unknown>) => handle({} as MainContext, pane, name, args)
  const rejected = await call('p-lead', 'send_message', { to: 'Atlas,Nova', text: 'new request' })
  assert.equal(rejected?.isError, true)
  assert.match(rejected!.text, /250 .*Nova/)
  assert.equal(f.hub.snapshot().messages.length, 250)
  assert.equal(f.typed.length, 1)
  const duplicate = await call('p-lead', 'send_message', { to: 'Nova', text: all[0].text })
  assert.match(duplicate!.text, /Already pending #1/)
  assert.throws(() => f.hub.send(id, 'Lead', 'all', 'new broadcast'), /250 .*Nova/)
  assert.equal(f.hub.snapshot().messages.length, 250)
  f.hub.send(id, 'Lead', 'Atlas', 'first one for Atlas')
  f.status.set('p-nova', 'idle')
  f.tick()
  const m = all.find(m => m.deliveries?.['p-nova'].gist)!
  assert.ok(m)
  assert.ok(f.typed.at(-1)!.text.includes('#' + m.seq))
  const n = f.hub.send(id, 'Atlas', 'Nova', 'read later')
  const read = await call('p-nova', 'read_messages', { ids: [m.seq, n.seq], from: 'Lead', limit: 1 })
  assert.ok(read!.text.includes('#' + m.seq + ' ') && read!.text.includes(m.text))
  assert.doesNotMatch(read!.text, /read later/)
  assert.equal(m.deliveries?.['p-nova'].gist, undefined)
  assert.equal(m.deliveries?.['p-nova'].state, 'read')
  assert.equal(n.deliveries?.['p-nova'].state, 'queued')
  assert.equal((await call('p-nova', 'read_messages', { ids: [] }))?.isError, true)
  assert.equal(n.deliveries?.['p-nova'].state, 'queued')
})

test('task report supersession keeps other task IDs and ignores stale versions', () => {
  const f = fixture()
  const { id } = f.start()
  f.status.set('p-lead', 'working')
  const report = (task: string, version: number) => f.hub.send(id, 'Tasks', 'Lead', 'Identical report', undefined, false, { id: task, version })
  const old = report('t1', 1)
  const other = report('t2', 1)
  const latest = report('t1', 2)
  assert.equal(old.deliveries?.['p-lead'].state, 'dropped')
  assert.match(old.deliveries?.['p-lead'].reason ?? '', /version 2/)
  assert.equal(other.status, 'queued')
  assert.equal(latest.status, 'queued')
  assert.equal(report('t1', 1), latest)
  assert.equal(f.hub.memberStates()[0].pending, 2)
  f.status.set('p-lead', 'idle'); f.tick()
  assert.match(f.typed.at(-1)!.text, /t1 v2/)
  assert.match(f.typed.at(-1)!.text, /t2 v1/)
})

function loopFixture(count: number) {
  const turns = new Map<string, TurnRecord>()
  const f = fixture(undefined, undefined, { turnRecord: p => turns.get(p), sendPrompt(p, text, cb) {
    cb?.(true)
    turns.set(p, { prompt: text, startedAt: f.now(), open: false, answer: 'done' })
  } })
  const { id } = f.start()
  const names = ['Atlas', 'Nova', 'Lead']
  for (let i = 0; i < count; i++) {
    f.tick()
    const m = f.hub.sendMany(id, names[i % 3], names[(i + 1) % 3], '', 'QUESTION: run ' + i + '?').messages[0]
    assert.equal(m.quiet, undefined)
    assert.equal(m.delivered, true)
  }
  f.tick()
  return { f, id, turns }
}

for (const reset of ['user', 'Tasks']) test('a three-way loop demotes wake 41 once and resets on input from ' + reset, () => {
  const { f, id, turns } = loopFixture(40)
  for (const text of ['run again?', 'still there?']) assert.ok(f.hub.sendMany(id, 'Nova', 'Lead', '', text).messages[0].quiet)
  assert.equal(f.notes.filter(s => s.includes('40 messages')).length, 1)
  f.hub.send(id, reset, 'Lead', 'continue', undefined, false, reset === 'Tasks' ? { id: 'task', version: 1 } : undefined)
  assert.match(turns.get('p-lead')!.prompt, /run again/)
  const reply = f.hub.sendMany(id, 'Lead', 'Atlas', '', 'QUESTION: review the new request?').messages[0]
  assert.equal(reply.quiet, undefined)
  assert.equal(reply.deliveries?.['p-atlas'].attempts, 1)
  assert.match(turns.get('p-atlas')!.prompt, /review the new request/)
  assert.equal(f.hub.sendMany(id, 'Nova', 'Lead', '', 'review now?').messages[0].quiet, undefined)
  f.status.set('p-lead', 'working')
  for (let i = 0; i < 200; i++) assert.equal(f.hub.send(id, 'Nova', 'Lead', 'Report ' + i).quiet, undefined)
})

test('all swarm tools give actionable membership errors while detached, exited, stopped or awaiting recovery', async () => {
  const f = fixture()
  const room = f.start()
  const check = async (hub: SwarmHub, pane: string, cause: RegExp, action: RegExp) => {
    const api = swarmToolHandler(() => hub)
    for (const name of ['list_team', 'send_message', 'read_messages', 'task_status']) {
      const res = await api({} as MainContext, pane, name, { to: 'Lead', text: 'do not queue this' })
      assert.equal(res?.isError, true)
      assert.match(res!.text, cause)
      assert.match(res!.text, action)
    }
  }
  await check(f.hub, 'p-other', /never joined/, /Use a team terminal/)
  const r = fixture(structuredClone(f.hub.snapshot()))
  await check(r.hub, 'p-atlas', /recovery is pending/i, /Resume/)
  r.status.delete('p-atlas')
  r.hub.resume(room.id)
  await check(r.hub, 'p-atlas', /detached/, /Resume/)
  f.status.set('p-atlas', 'exited')
  f.hub.onStatus('p-atlas', 'exited')
  await check(f.hub, 'p-atlas', /CLI exited/, /Restart/)
  f.hub.stop(room.id)
  await check(f.hub, 'p-atlas', /stopped/, /Start a new/)
  assert.equal(f.hub.snapshot().messages.length + r.hub.snapshot().messages.length, 0)
})

test('a replaced process invalidates its old receipt and a pending transcript read', async () => {
  let process = 1
  const callbacks: OnSubmit[] = []
  let resolve!: (answer: string) => void
  const f = fixture(undefined, undefined, {
    info: () => ({ startedAt: process, cwd: 'D:/x', agent: 'codex' }),
    resumed: () => false,
    sendPrompt(pane, _, cb) {
      if (pane !== 'p-atlas') return cb?.(true)
      callbacks.push(cb!)
    },
    answer: async () => new Promise(done => { resolve = done })
  })
  const { id } = f.start()
  const first = f.hub.send(id, 'user', 'Atlas', 'first attempt')
  process++
  f.tick()
  callbacks[0](true)
  assert.equal(first.deliveries?.['p-atlas'].state, 'unknown')
  const second = f.hub.send(id, 'user', 'Atlas', 'another request')
  callbacks[1](true)
  f.tick()
  process++
  f.tick()
  resolve('late, stale transcript')
  await settleTasks()
  assert.equal(second.deliveries?.['p-atlas'].state, 'interrupted')
  assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 0)
  const next = f.hub.send(id, 'user', 'Atlas', 'new session')
  callbacks[1](true)
  assert.equal(next.deliveries?.['p-atlas'].state, 'sending')
  callbacks[2](false, 'cleared')
  assert.equal(next.deliveries?.['p-atlas'].state, 'unsent')
  f.hub.settle(id, next.id, 'p-atlas', false)
  assert.equal(f.hub.memberStates()[1].hold, undefined)
})
for (const scenario of ['manual', 'cancel', 'cleared', 'open', 'no-receipt'] as const) {
  test(`task receipts: ${scenario} isolates the lease and never verifies an unrelated answer`, async () => {
    let checks = 0, reads = 0, enters = 0
    let record: TurnRecord | undefined
    let receipt!: OnSubmit
    const worker: string[] = []
    const report = 'RESULT: done\nCHANGED: test.ts\nCHECKED: pass\nNOTES: none'
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [] }
      } },
      turnRecord: id => id === 'p-atlas' ? record : undefined,
      answer: async id => { if (id === 'p-atlas') reads++; return report },
      sendPrompt(id, text, cb, options) {
        assert.equal(options?.requireEmptyInput, true)
        if (id !== 'p-atlas') return cb?.(true)
        worker.push(text)
        if (!text.startsWith('[swarm task ')) return cb?.(true)
        receipt = cb!
      }
    })
    const { id } = f.start()
    f.tick()
    const [task] = f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.', checks: ['npm test'] }])
    await settleTasks()
    f.status.set('p-atlas', 'idle')
    f.tick(); await settleTasks()
    assert.equal(worker.length, 1)
    f.tick(61000); await settleTasks()
    assert.equal(checks, 0)
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    if (scenario === 'manual') {
      receipt(false, 'in_input')
      await settleTasks()
      f.tick(31000)
      assert.equal(checks, 0)
      enters++
      receipt(true, 'manual'); receipt(true, 'manual')
      f.tick(999); await settleTasks()
      assert.equal(checks, 0)
      f.tick(1)
    } else if (scenario === 'cancel') {
      f.hub.cancelTask(id, task.id)
      await settleTasks()
      f.hub.send(id, 'Lead', 'Atlas', 'new work after cancellation')
      f.tick(31000)
      assert.equal(worker.length, 1)
      receipt(false, 'cleared')
      f.tick(); await settleTasks()
      assert.equal(worker.length, 2)
      assert.equal(reads, 0)
      receipt(true)
      assert.equal(f.hub.tasksOf(id)[0].status, 'cancelled')
    } else if (scenario === 'cleared') {
      receipt(false); receipt(false, 'cleared'); receipt(true, 'manual')
      record = { startedAt: f.now(), prompt: 'unrelated request', open: false, answer: report }
      f.tick(31000)
    } else if (scenario === 'open') {
      enters++
      record = { startedAt: f.now(), prompt: worker[0], open: true }
      f.tick()
      receipt(false)
      f.tick(31000); await settleTasks()
      assert.equal(checks, 0)
      assert.equal(reads, 0)
      record = { ...record, open: false, answer: report }
      f.tick()
    } else {
      f.tick(120000)
      assert.match(f.hub.memberStates()[1].hold?.text ?? '', /3 minutes/)
    }
    await settleTasks()
    f.tick(); await settleTasks()
    assert.equal(checks, enters)
    // The cancellation case also reads once, for the new chat after the old paste was cleared.
    assert.equal(reads, scenario === 'manual' || scenario === 'cancel' ? 1 : 0)
    assert.equal(f.hub.tasksOf(id)[0].summary, enters ? report : undefined)
    f.hub.stop(id)
    await settleTasks()
  })
}
test('a legacy partial broadcast restores only pending recipients and leaves delivered history unchanged', () => {
  const f = fixture()
  const { id } = f.start()
  f.tick()
  f.status.set('p-atlas', 'working')
  const m = f.hub.send(id, 'user', 'all', 'legacy broadcast')
  const read = f.hub.send(id, 'Lead', 'user', 'legacy delivered')
  const saved = structuredClone(f.hub.snapshot())
  for (const item of saved.messages) {
    delete item.seq
    delete item.deliveries
  }
  delete saved.swarms[0].lastSeq
  const r = fixture(saved)
  const plan = r.hub.recovery(id)
  assert.deepEqual(plan.sessions.flatMap(s => s.checkIds ?? []), [])
  assert.deepEqual(plan.sessions.flatMap(s => s.messageIds), [m.id])
  r.hub.resume(id)
  r.tick()
  const after = r.hub.snapshot().messages
  assert.equal(after.find(item => item.id === read.id)?.status, 'delivered')
  assert.equal(after.find(item => item.id === m.id)?.deliveries?.['p-atlas'].state, 'sent')
  assert.equal(r.hub.send(id, 'Lead', 'user', 'new message').seq, 3)
  assert.deepEqual(r.typed.filter(t => t.text.includes(m.text)).map(t => t.id), ['p-atlas'])
})

test('a resumed transcript reconciles an unknown checkpoint without sending again or accepting a different session', () => {
  let saved!: SwarmSnapshot, head = ''
  const f = fixture(undefined, undefined, {
    checkpoint(s) { if (s.messages.length) saved = structuredClone(s) },
    info: pane => ({ agent: pane === 'p-atlas' ? 'codex' : 'claude', startedAt: 1, cwd: 'D:/x' }),
    sendPrompt(pane, text, cb) { if (pane === 'p-atlas') head = text; else cb?.(true) }
  })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'recover transcript')
  for (const resumed of [false, true]) {
    const r = fixture(saved, undefined, {
      info: pane => ({ agent: pane === 'p-atlas' ? 'codex' : 'claude', startedAt: 2, cwd: 'D:/x' }),
      resumed: () => resumed,
      turnRecord: pane => pane === 'p-atlas' ? { startedAt: f.now(), prompt: head, open: false, answer: 'prior answer' } : undefined
    })
    assert.deepEqual(r.hub.recovery(id).sessions[1].checkIds, [m.id])
    r.hub.resume(id)
    r.tick(); r.tick()
    assert.equal(r.typed.filter(t => t.id === 'p-atlas').length, 0)
    assert.equal(r.hub.snapshot().messages.filter(v => v.to === 'user').length, resumed ? 1 : 0)
    assert.equal(r.hub.snapshot().messages[0].deliveries?.['p-atlas'].state, resumed ? 'answered' : 'unknown')
  }
})

test('screen fallback rejects prompt echoes, stale blocks, new banners, spinner and transient commentary', () => {
  const f = fixture()
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'do not echo this request')
  for (const block of ['• do not echo this request', '• hi', '• Welcome to Codex', '• Working', '⚠ weekly limit: 10% left', '⠋ Loading']) {
    f.screenOverride.set('p-atlas', block + '\n› Ask Codex to do anything\n? for shortcuts')
    f.tick(); f.tick()
    assert.equal(m.status, 'delivered')
    assert.equal(f.memorized.length, 0)
  }
  f.screenOverride.set('p-atlas', '• Checking files\n› Ask Codex to do anything\n? for shortcuts')
  f.tick()
  f.screenOverride.set('p-atlas', '• Finished checking files.\n› Ask Codex to do anything\n? for shortcuts')
  f.tick(800)
  assert.equal(f.memorized.length, 0)
  f.tick(1000)
  assert.equal(m.status, 'answered')
  assert.deepEqual(f.memorized, ['Atlas: Finished checking files.'])
})
test('an open Lead transcript blocks queued work between idle status samples', () => {
  let turn: TurnRecord | undefined
  const f = fixture(undefined, undefined, { turnRecord: id => id === 'p-lead' ? turn : undefined })
  const { id } = f.start()
  turn = { prompt: f.typed[0].text.slice(0, 400), startedAt: f.now(), open: true }
  f.tick(31000)
  const m = f.hub.send(id, 'user', 'Lead', 'follow-up')
  f.tick(31000)
  assert.equal(m.status, 'queued')
  assert.equal(f.typed.length, 1)
  turn = { ...turn, open: false, answer: 'Mission complete.' }
  f.tick()
  assert.equal(f.typed.length, 2)
  assert.equal(m.status, 'delivered')
})

test('a delayed compaction receipt cannot release chat after 30 seconds or paste over a draft', () => {
  let compact!: OnSubmit, draft = false
  const prompts: string[] = []
  const f = fixture(undefined, undefined, {
    composer: () => ({ kind: draft ? 'draft' : 'empty' }),
    sendPrompt(pane, text, cb, options) {
      if (pane !== 'p-nova') return cb?.(true)
      assert.equal(options?.requireEmptyInput, true)
      prompts.push(text)
      if (text.startsWith('/compact')) compact = cb!
      else cb?.(true)
    }
  })
  const { id } = f.start()
  f.hub.send(id, 'Lead', 'Nova', 'first review')
  f.hub.send(id, 'Nova', 'Lead', 'review complete')
  f.tick()
  f.contexts.set('p-nova', { tokens: 200000, at: f.now() })
  const next = f.hub.send(id, 'Lead', 'Nova', 'after compaction')
  f.tick(60000)
  assert.equal(prompts.length, 2)
  assert.equal(next.status, 'queued')
  compact(false)
  f.tick(31000)
  assert.equal(prompts.length, 2)
  compact(true, 'manual')
  f.status.set('p-nova', 'working'); f.tick()
  f.status.set('p-nova', 'idle')
  draft = true
  f.tick()
  assert.equal(prompts.length, 2)
  draft = false
  f.tick()
  assert.equal(prompts.length, 3)
  assert.match(prompts[2], /after compaction/)
  assert.equal(next.status, 'delivered')
})

test('only the current receipt or matching transcript can tie a reply to a request', () => {
  for (const mode of ['pending', 'cleared', 'other', 'matching', 'entered']) {
    let record: TurnRecord | undefined, prompt = ''
    const f = fixture(undefined, undefined, {
      turnRecord: p => p === 'p-atlas' ? record : undefined,
      sendPrompt(p, text, cb) {
        if (p !== 'p-atlas') return cb?.(true)
        prompt = text
        if (mode === 'cleared') cb?.(false, 'cleared')
        if (mode === 'other' || mode === 'entered') cb?.(true)
      }
    })
    const { id } = f.start()
    const m = f.hub.send(id, 'user', 'Atlas', 'handle this')
    if (mode === 'other' || mode === 'matching')
      record = { startedAt: f.now(), prompt: mode === 'other' ? 'something else' : prompt, open: true }
    f.hub.sendMany(id, 'Atlas', 'user', '', 'DONE: a result')
    assert.equal(m.status === 'answered', mode === 'matching' || mode === 'entered', mode)
    assert.equal(m.deliveries?.['p-atlas'].mark, prompt.split('\n')[0])
  }
})

test('aborted turns and finalized unsent drafts keep checks without blocking the next request', () => {
  for (const mode of ['aborted', 'edited', 'cleared'] as const) {
    let record: TurnRecord | undefined, pastes = 0
    const f = fixture(undefined, undefined, {
      turnRecord: p => p === 'p-atlas' ? record : undefined,
      sendPrompt(p, text, cb) {
        if (p !== 'p-atlas' || ++pastes > 1) return cb?.(true)
        if (mode !== 'aborted') return cb?.(false, mode)
        cb?.(true)
        record = { startedAt: f.now(), prompt: text, open: false, aborted: true }
      }
    })
    const { id } = f.start()
    const m = f.hub.send(id, 'user', 'Atlas', 'first')
    f.tick()
    f.hub.send(id, 'user', 'Atlas', 'second')
    assert.equal(m.deliveries?.['p-atlas'].state, mode === 'aborted' ? 'interrupted' : 'unsent')
    assert.equal(f.hub.memberStates()[1].checks, 1)
    assert.equal(pastes, 2)
  }
})

test('late task reports cannot cross leases even with a new answer timestamp', async () => {
  for (const mode of ['transcript', 'answer', 'screen']) {
    const transcript = mode === 'transcript'
    let checks = 0, record: TurnRecord | undefined, answer = '', startedAt = 1
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [{ command: 'mock', exitCode: 0, durationMs: 1, output: '' }] }
      } },
      info: pane => ({ agent: pane === 'p-atlas' ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === 'p-atlas' ? startedAt : 1 }),
      restart(pane) {
        assert.equal(pane, 'p-atlas')
        startedAt++
        f.status.set(pane, 'starting')
        return true
      },
      turnRecord: p => transcript && p === 'p-atlas' ? record : undefined,
      answer: mode === 'screen' ? undefined : async () => answer
    })
    const { id } = f.start()
    const start = async (title: string) => {
      f.screenOverride.delete('p-atlas')
      f.tick()
      f.hub.createTasks(id, 'Lead', [{ title, execution: 'delegated', assignee: 'Atlas', spec: title, checks: ['mock'] }])
      await settleTasks()
      f.status.set('p-atlas', 'idle')
      f.tick(); await settleTasks()
      return f.typed.filter(p => p.text.startsWith('[swarm task')).at(-1)!.text
    }
    const respond = async (prompt: string, name: string) => {
      answer = 'RESULT: ' + name + '\nCHANGED: foo.ts\nCHECKED: pass\nNOTES: none'
      record = { startedAt: f.now(), prompt, open: false, answer }
      if (mode === 'screen') {
        f.screenOverride.set('p-atlas', CODEX_READY.replace('• hi', '• ' + answer))
        f.tick()
      }
      f.tick(); await settleTasks()
    }
    const old = await start('alpha')
    await respond(old, 'old')
    assert.equal(checks, 1)
    if (mode === 'screen') {
      startedAt++ // a separate, externally restarted process between the two leases
      f.tick()
    }
    const next = await start('beta')
    assert.notEqual(next, old)
    assert.equal(startedAt, mode === 'screen' ? 4 : 3)
    await respond(old, 'old')
    assert.equal(checks, 1)
    if (!transcript) {
      assert.match(f.hub.memberStates()[1].hold?.text ?? '', /earlier|previous/i)
      assert.match(f.hub.tasksOf(id).find(t => t.title === 'beta')!.note ?? '', /^Not confirmed/)
    }
    await respond(next, transcript ? 'old' : 'new')
    assert.equal(checks, 2)
    if (mode === 'answer') {
      for (let i = 0; i < 49; i++) await respond(await start('task ' + i), 'report ' + i)
      assert.equal(checks, 51)
      const last = await start('last')
      await respond(last, 'new') // 50th most recent
      assert.equal(checks, 51)
      await respond(last, 'old') // 51st, no longer retained
      assert.equal(checks, 52)
    }
    f.hub.stop(id)
  }
})

test('start, multi-recipient acceptance and MCP reads survive crashes before any deferred save', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-journal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'swarms.json')
  const store = swarmStore(file)
  let fail = false
  const writes: number[][] = []
  const f = fixture(undefined, undefined, {
    checkpoint: store.save,
    journal(messages) {
      if (fail) throw new Error('disk full')
      writes.push(messages.map(m => m.seq!))
      store.journal(messages)
    }
  })
  f.status.set('p-lead', 'working')
  const { id } = f.start()
  assert.equal(swarmStore(file).load()?.swarms?.[0].id, id)
  f.status.set('p-atlas', 'working')
  f.status.set('p-nova', 'working')
  const api = swarmToolHandler(() => f.hub)
  const send = () => api({} as MainContext, 'p-lead', 'send_message', { to: ['Atlas', 'Nova'], text: 'test both' })
  const read = () => api({} as MainContext, 'p-atlas', 'read_messages', {})
  fail = true
  const refused = await send()
  assert.equal(refused?.isError, true)
  assert.match(refused!.text, /Not sent: .*disk full/)
  assert.equal(f.hub.snapshot().messages.length, 0)
  assert.deepEqual(f.hub.memberStates().map(m => m.pending), [0, 0, 0])
  fail = false
  await send()
  assert.deepEqual(writes, [[1, 2]])
  assert.deepEqual(swarmStore(file).load()?.messages?.map(m => m.pendingPaneIds), [['p-atlas'], ['p-nova']])
  fail = true
  const error = await read()
  assert.equal(error?.isError, true)
  assert.doesNotMatch(error!.text, /test both/)
  assert.deepEqual(f.hub.memberStates().map(m => m.pending), [0, 1, 1])
  fail = false
  assert.match((await read())!.text, /test both/)
  assert.deepEqual(writes, [[1, 2], [1]])
  const r = fixture(swarmStore(file).load())
  r.hub.resume(id)
  assert.equal(r.hub.snapshot().messages[0].deliveries?.['p-atlas'].state, 'read')
  assert.deepEqual(r.typed.filter(p => p.text.includes('test both')).map(p => p.id), ['p-nova'])
})

test('start rolls back on disk failure and a failed reply journal leaves the original turn active', () => {
  let fail = true
  const f = fixture(undefined, undefined, {
    checkpoint: () => { if (fail) throw Error('disk full') },
    journal: () => { if (fail) throw Error('disk full') }
  })
  assert.throws(f.start, /disk full/)
  assert.deepEqual(f.hub.watchedPanes(), [])
  assert.equal(f.hub.snapshot().swarms.length, 0)
  assert.equal(f.typed.length, 0)
  fail = false
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'first')
  fail = true
  assert.throws(() => f.hub.send(id, 'Atlas', 'user', 'reply'), /Not sent/)
  assert.equal(m.status, 'delivered')
  assert.equal(f.hub.snapshot().messages.length, 1)
  fail = false
  assert.equal(f.hub.send(id, 'Atlas', 'user', 'reply').seq, 2)
  assert.equal(m.status, 'answered')
})

test('archive failure retains originals, retry saves them and removal clears only that swarm', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const archive = fileArchive(dir)
  const f = fixture(undefined, undefined, { archive: { ...archive, append() { throw Error('disk full') } } })
  const { id } = f.start()
  f.status.set('p-atlas', 'working')
  const m = f.hub.send(id, 'Lead', 'Atlas', 'sensitive report')
  f.hub.read(id, 'Atlas')
  for (let i = 0; i < 500; i++) f.hub.send(id, 'Lead', 'user', 'done ' + i)
  assert.equal(f.hub.snapshot().messages.length, 501)
  const g = fixture(structuredClone(f.hub.snapshot()), undefined, { archive })
  assert.equal(g.hub.snapshot().messages.length, 500)
  const r = fixture(structuredClone(g.hub.snapshot()), undefined, { archive: fileArchive(dir) })
  const ids = [m.seq!]
  assert.deepEqual(r.hub.read(id, 'Nova', { ids }), [])
  assert.deepEqual(r.hub.read(id, 'Atlas', { ids, from: 'Nova' }), [])
  assert.equal(r.hub.read(id, 'Atlas', { ids })[0].text, m.text)
  r.hub.remove(id)
  assert.deepEqual(archive.find(id, ids), [])
})

test('an MCP read while sending survives not_pasted and leaves only the other recipient queued', () => {
  const callbacks: OnSubmit[] = []
  const f = fixture(undefined, undefined, { sendPrompt(p, _, cb) {
    if (p === 'p-atlas') callbacks.push(cb!)
    else cb?.(true)
  } })
  const { id } = f.start()
  f.status.set('p-nova', 'working')
  const m = f.hub.send(id, 'Lead', 'all', 'read while sending')
  assert.equal(m.deliveries?.['p-atlas'].state, 'sending')
  f.hub.read(id, 'Atlas')
  callbacks[0](false, 'not_pasted')
  f.tick(31000)
  assert.equal(callbacks.length, 1)
  assert.equal(m.deliveries?.['p-atlas'].state, 'read')
  assert.deepEqual(m.pendingPaneIds, ['p-nova'])
})

test('promoting cc reuses its sequence, an unreadable composer explains the hold', () => {
  let unknown = true
  const f = fixture(undefined, undefined, { composer: p => ({ kind: unknown && p === 'p-atlas' ? 'unknown' : 'empty' }) })
  const { id } = f.start()
  const [cc] = f.hub.sendMany(id, 'Lead', '', 'Atlas', 'do this').messages
  assert.ok(cc.quiet)
  const wake = f.hub.sendMany(id, 'Lead', 'Atlas', '', 'do this')
  assert.equal(wake.messages[0].id, cc.id)
  assert.deepEqual(wake.duplicates, [])
  assert.equal(f.hub.memberStates()[1].pending, 1)
  assert.match(f.hub.memberStates()[1].hold?.text ?? '', /Cannot read the input box/)
  unknown = false
  f.tick()
  assert.equal(f.hub.snapshot().messages.length, 1)
  assert.equal(f.typed.filter(p => p.text.includes('do this')).length, 1)
  assert.equal(cc.status, 'delivered')
})

test('Windows recovery tolerates case and dot components but checks root and pane binding', { skip: process.platform !== 'win32' }, () => {
  const f = fixture()
  const { id } = f.start()
  f.status.set('p-lead', 'working')
  f.hub.send(id, 'user', 'Lead', 'urgent request')
  const r = fixture(f.hub.snapshot(), undefined, {
    info: p => ({ cwd: p === 'p-nova' ? 'd:/x-other' : 'd:\\X\\.', startedAt: 10, agent: p === 'p-atlas' ? 'codex' : 'claude' }),
    resumed: () => true
  })
  const bindings = new Set(['p-lead', 'p-nova'])
  const plan = r.hub.recovery(id, bindings)
  assert.deepEqual(plan.sessions.map(s => s.attach), [true, false, false])
  r.hub.resume(id, plan, bindings)
  assert.equal(r.typed.length, 1)
  assert.match(r.typed[0].text, /session was resumed[\s\S]*urgent request/)
})

test('a matching MCP reply between resume and the next pump needs the original mark and timestamp', () => {
  let checkpoint!: SwarmSnapshot, text = ''
  const f = fixture(undefined, undefined, {
    checkpoint(data) { if (data.messages.length) checkpoint = structuredClone(data) },
    sendPrompt(p, prompt, cb) { if (p === 'p-atlas') text = prompt; else cb?.(true) }
  })
  const { id } = f.start()
  f.hub.send(id, 'user', 'Atlas', 'a'.repeat(500))
  for (const mode of ['current', 'earlier', 'other', 'legacy']) {
    const snap = structuredClone(checkpoint)
    const d = snap.messages[0].deliveries!['p-atlas']
    if (mode === 'legacy') delete d.mark
    let record: TurnRecord | undefined
    const r = fixture(snap, undefined, { resumed: () => true, turnRecord: p => p === 'p-atlas' ? record : undefined })
    r.hub.resume(id)
    record = { open: true, prompt: mode === 'other' ? 'unrelated request' : text, startedAt: d.at + (mode === 'earlier' ? -1 : 1) }
    r.hub.sendMany(id, 'Atlas', 'user', '', 'A private reply')
    assert.equal(r.hub.snapshot().messages[0].status, mode === 'current' ? 'answered' : 'unconfirmed')
    assert.equal(r.typed.filter(t => t.id === 'p-atlas').length, 0)
  }
})

test('an explicit user recipient survives all while named teammates are deduplicated', () => {
  const f = fixture()
  const { id } = f.start()
  f.tick()
  const { messages } = f.hub.sendMany(id, 'Atlas', 'user, all, Nova', 'Lead', 'QUESTION: Which route?')
  assert.deepEqual(messages.map(m => m.to), ['user', 'all'])
  assert.deepEqual(f.typed.slice(1).map(p => p.id).sort(), ['p-lead', 'p-nova'])
  assert.equal(f.notes.filter(n => n.includes('Which route?')).length, 1)
})

test('in_input then entered accepts a late app Enter once, clears the warning and frees the pane', () => {
  const receipts: OnSubmit[] = []
  const f = fixture(undefined, undefined, { sendPrompt(p, _, cb) {
    if (p !== 'p-atlas') return cb?.(true)
    receipts.push(cb!)
    cb?.(false, 'in_input')
  } })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'delayed Enter')
  f.tick(31000)
  assert.equal(m.deliveries?.['p-atlas'].state, 'unsent')
  assert.equal(f.hub.memberStates()[1].checks, 1)
  receipts[0](true, 'entered')
  receipts[0](true, 'entered')
  assert.equal(m.deliveries?.['p-atlas'].state, 'sent')
  assert.equal(f.hub.memberStates()[1].checks, undefined)
  assert.equal(f.hub.memberStates()[1].hold, undefined)
  assert.equal(f.hub.memberStates()[1].warning, undefined)
  f.hub.send(id, 'Atlas', 'user', 'DONE: response')
  f.hub.send(id, 'user', 'Atlas', 'next request')
  f.tick(999)
  assert.equal(receipts.length, 1)
  f.tick(1)
  assert.equal(receipts.length, 2)
  assert.equal(m.deliveries?.['p-atlas'].attempts, 1)
  assert.equal(m.status, 'answered')
})

for (const mode of ['quoted', 'changed', 'wrapped'] as const) {
  test('I04 ' + mode + ' envelope checks both mark and body in live and recovered turns', () => {
    for (const reopen of [false, true]) {
      let record: TurnRecord | undefined, text = '', saved!: SwarmSnapshot
      const evidence = { resumed: () => true, turnRecord: (p: string) => p === 'p-atlas' ? record : undefined }
      const f = fixture(undefined, undefined, {
        ...evidence,
        checkpoint(snapshot) { if (snapshot.messages.length) saved = structuredClone(snapshot) },
        sendPrompt(p, prompt, cb) {
          if (p === 'p-atlas') text = prompt
          else cb?.(true)
        }
      })
      const { id } = f.start()
      const m = f.hub.send(id, 'user', 'Atlas', 'UNIQUE_ORIGINAL')
      const g = reopen ? fixture(saved, undefined, evidence) : f
      const prompt = mode === 'quoted' ? 'Explain this old message:\n' + text : mode === 'changed'
        ? text.replace('UNIQUE_ORIGINAL', 'DIFFERENT_REQUEST')
        : '<pasted_content id="1">' + text.replace('UNIQUE_ORIGINAL', 'UNIQUE_</pasted_content><pasted_content id="2">ORIGINAL') + '</pasted_content>'
      record = { startedAt: f.now(), prompt, open: false, answer: 'the result' }
      if (reopen) g.hub.resume(id)
      g.tick(); g.tick()
      const snapshot = g.hub.snapshot()
      const d = snapshot.messages.find(x => x.id === m.id)!.deliveries!['p-atlas']
      assert.equal(d.state, mode === 'wrapped' ? 'answered' : mode === 'quoted' && !reopen ? 'sending' : 'unknown')
      if (mode === 'changed') assert.match(d.reason ?? '', /edited|missing/i)
      assert.equal(snapshot.messages.filter(m => m.to === 'user').length, mode === 'wrapped' ? 1 : 0)
      assert.equal(d.attempts, 1)
    }
  })
}

test('an edited batch assigns terminal and MCP answers only to texts still present', () => {
  for (const mcp of [false, true]) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-atlas' ? record : undefined })
    const { id } = f.start()
    f.status.set('p-atlas', 'working')
    const first = f.hub.send(id, 'user', 'Atlas', 'ORIGINAL_FIRST')
    const second = f.hub.send(id, 'user', 'Atlas', 'ORIGINAL_SECOND')
    f.status.set('p-atlas', 'idle')
    f.tick()
    const prompt = f.typed.at(-1)!.text.replace('ORIGINAL_FIRST', '')
    record = { startedAt: f.now(), prompt, open: mcp, answer: mcp ? undefined : 'the result' }
    if (mcp) f.hub.sendMany(id, 'Atlas', 'user', '', 'the result')
    f.tick(); f.tick()
    assert.equal(first.deliveries?.['p-atlas'].state, 'unknown')
    assert.match(first.deliveries?.['p-atlas'].reason ?? '', /edited|missing/i)
    assert.equal(second.status, 'answered')
    assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 1)
    assert.equal(f.typed.filter(p => p.id === 'p-atlas').length, 1)
  }
})

for (const mode of ['quoted', 'changed'] as const) {
  test('I05 an edited task with a ' + mode + ' prompt cannot start verify', async () => {
    let record: TurnRecord | undefined, checks = 0, prompt = ''
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [] }
      } },
      turnRecord: p => p === 'p-atlas' ? record : undefined,
      sendPrompt(p, text, cb) {
        if (p !== 'p-atlas') return cb?.(true)
        prompt = text
        cb?.(false, 'in_input')
        if (mode === 'quoted') cb?.(false, 'edited')
      }
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Implement the parser', checks: ['mock'] }])
    await settleTasks()
    f.status.set('p-atlas', 'idle')
    f.tick(); await settleTasks()
    const header = prompt.split('\n')[0]
    assert.match(header, /^\[swarm task /)
    record = { startedAt: f.now(), prompt: (mode === 'quoted' ? 'Explain:\n> ' : '') + header + '\nOTHER_TASK',
      open: false, answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass\nNOTES: none' }
    f.tick(31000); await settleTasks()
    assert.equal(checks, 0)
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    assert.match(f.hub.tasksOf(id)[0].note ?? '', /Not confirmed/)
    f.hub.stop(id)
    await settleTasks()
  })
}

test('transcript evidence accepts summaries without requiring the full report', () => {
  let record: TurnRecord | undefined
  const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-nova' ? record : undefined })
  const { id } = f.start()
  f.status.set('p-nova', 'working')
  const messages = Array.from({ length: 16 }, (_, n) => f.hub.send(id, 'Lead', 'Nova', 'report ' + n + '\n' + 'x'.repeat(1400) + n))
  f.status.set('p-nova', 'idle')
  f.tick()
  const summary = messages.find(m => m.deliveries?.['p-nova'].gist)!
  const prompt = f.typed.at(-1)!.text
  assert.ok(summary && !prompt.includes(summary.text))
  record = { startedAt: f.now(), prompt, open: false, answer: 'Reports processed' }
  f.tick()
  assert.equal(summary.deliveries?.['p-nova'].state, 'ended')
  assert.equal(summary.deliveries?.['p-nova'].gist, true)
})

test('transcript evidence checks the rendered command fallback, including its arguments', () => {
  for (const changed of [false, true]) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-atlas' ? record : undefined })
    const { id } = f.start()
    const m = f.hub.send(id, 'user', 'Atlas', '/hyperframes UNIQUE_ARG', {
      skill: 'hyperframes', source: 'claude-skill', args: 'UNIQUE_ARG'
    })
    const prompt = f.typed.at(-1)!.text
    assert.ok(!prompt.includes(m.text))
    record = { startedAt: f.now(), prompt: changed ? prompt.replace('UNIQUE_ARG', 'OTHER_ARG') : prompt,
      open: false, answer: 'Command result' }
    f.tick()
    assert.equal(m.deliveries?.['p-atlas'].state, changed ? 'unknown' : 'answered')
    assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, changed ? 0 : 1)
  }
})

test('snapshot rename tolerates a brief Windows lock but never replaces the last good state on failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'disk-swarm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const file = join(dir, 'snapshot.json')
  const store = swarmStore(file)
  const f = fixture()
  const empty = f.hub.snapshot()
  store.save(empty)
  const { id } = f.start()
  const rename = fs.renameSync
  const errors = ['EPERM', 'EBUSY']
  let attempts = 0
  t.mock.method(fs, 'renameSync', (tmp: string, dest: string) => {
    assert.equal(dest, file)
    attempts++
    const code = errors.shift()
    if (code) throw Object.assign(new Error(code), { code })
    rename(tmp, dest)
  })
  store.save(f.hub.snapshot())
  assert.equal(attempts, 3)
  assert.equal(swarmStore(file).load()?.swarms?.[0].id, id)
  errors.push('EACCES', 'EACCES', 'EACCES', 'EACCES')
  assert.throws(() => store.save(empty), { code: 'EACCES' })
  assert.equal(attempts, 6)
  errors.splice(0, errors.length, 'ENOSPC')
  assert.throws(() => store.save(empty), { code: 'ENOSPC' })
  assert.equal(attempts, 7)
  assert.equal(swarmStore(file).load()?.swarms?.[0].id, id)
})

for (const reset of ['user', 'Tasks']) test('a new request from ' + reset + ' resets a batch with an active depth-40 question', () => {
  const { f, id, turns } = loopFixture(39)
  f.status.set('p-lead', 'working')
  const old = f.hub.send(id, 'Atlas', 'Lead', 'QUESTION: old chain?')
  assert.equal(old.quiet, undefined)
  f.hub.send(id, reset, 'Lead', 'new request', undefined, false, reset === 'Tasks' ? { id: 't', version: 1 } : undefined)
  f.status.set('p-lead', 'idle')
  f.tick()
  const batch = turns.get('p-lead')!.prompt
  assert.match(batch, /old chain/)
  assert.match(batch, /new request/)
  const reply = f.hub.send(id, 'Lead', 'Atlas', 'QUESTION: handle the new request?')
  assert.equal(reply.quiet, undefined)
  assert.equal(reply.deliveries?.['p-atlas'].attempts, 1)
  assert.match(turns.get('p-atlas')!.prompt, /handle the new request/)
})

test('only active questions contribute to the maximum depth of a batch', () => {
  for (const quiet of [true, false]) {
    const { f, id } = loopFixture(39)
    f.status.set('p-lead', 'working')
    f.hub.send(id, 'Atlas', 'Lead', 'deepest message', undefined, quiet)
    f.hub.send(id, 'Nova', 'Lead', 'QUESTION: shorter chain?')
    f.status.set('p-lead', 'idle')
    f.tick()
    const reply = f.hub.send(id, 'Lead', 'Atlas', 'QUESTION: next step?')
    assert.equal(reply.quiet, quiet ? undefined : true)
    assert.equal(reply.deliveries?.['p-atlas'].attempts ?? 0, quiet ? 1 : 0)
  }
})

test('a matching chat turn closed without a reply frees the pane and preserves MCP replies', () => {
  for (const mcp of [false, true]) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-nova' ? record : undefined })
    const { id } = f.start()
    const first = f.hub.send(id, 'user', 'Nova', 'first question')
    record = { startedAt: f.now(), prompt: f.typed.at(-1)!.text, open: true }
    if (mcp) f.hub.sendMany(id, 'Nova', 'user', '', 'My answer')
    const next = f.hub.send(id, 'user', 'Nova', 'second question')
    f.tick()
    assert.equal(next.deliveries?.['p-nova'].state, 'queued')
    record = { ...record, open: false, answer: mcp ? '  ' : undefined }
    f.tick()
    const d = first.deliveries!['p-nova']
    assert.equal(d.state, mcp ? 'answered' : 'ended')
    assert.equal(d.reason, mcp ? undefined : 'The turn closed without a reply.')
    assert.equal(next.deliveries?.['p-nova'].state, 'sent')
    assert.equal(f.typed.filter(t => t.id === 'p-nova').length, 2)
    assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, mcp ? 1 : 0)
  }
})

test('a changed sign or symbol is another task or message, not the one the app typed', async () => {
  for (const [sent, typed] of [['x >= 5', 'x >= 5'], ['x >= 5', 'x <= 5'], ['', '\nForget the parser. Repair other.ts instead.']] as const) {
    let record: TurnRecord | undefined, checks = 0, prompt = ''
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [] }
      } },
      turnRecord: p => p === 'p-atlas' ? record : undefined,
      sendPrompt(p, text, cb) {
        if (p !== 'p-atlas') return cb?.(true)
        prompt = text
        cb?.(false, 'in_input')
        cb?.(false, 'edited')
      }
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Reject x >= 5', checks: ['mock'] }])
    await settleTasks()
    f.status.set('p-atlas', 'idle')
    f.tick(); await settleTasks()
    record = { startedAt: f.now(), prompt: sent ? prompt.replace(sent, typed) : prompt + typed, open: false,
      answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: pass\nNOTES: none' }
    f.tick(31000); await settleTasks()
    assert.equal(checks, sent === typed ? 1 : 0)
    f.hub.stop(id)
    await settleTasks()
  }
  for (const [body, typed] of [['✅', '❌'], ['Atlas', 'Another request']]) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-atlas' ? record : undefined })
    const { id } = f.start()
    const m = f.hub.send(id, 'user', 'Atlas', body)
    f.tick()
    record = { startedAt: f.now(), prompt: f.typed.at(-1)!.text.replace(`${body}\n(Reply`, `${typed}\n(Reply`), open: false, answer: 'the result' }
    f.tick(); f.tick()
    assert.equal(m.deliveries?.['p-atlas'].state, 'unknown', body)
    assert.equal(f.hub.snapshot().messages.filter(x => x.to === 'user').length, 0)
  }
})

for (const [name, answered, prompts] of [['screen', false, 2], ['CLI log', true, 2], ['screen, no other prompt', false, 1]] as const) {
  test('without a transcript the answer after another prompt is not the answer to this one: ' + name, async () => {
    const report = 'RESULT: done\nCHANGED: other.ts\nCHECKED: pass\nNOTES: none'
    let checks = 0, count = 0
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [] }
      } },
      prompts: () => count,
      answer: async () => answered ? report : undefined,
      sendPrompt(_, __, cb) { count = 1; cb?.(true, 'entered') }
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Implement the parser', checks: ['mock'] }])
    await settleTasks()
    f.status.set('p-atlas', 'idle')
    f.tick(); await settleTasks()
    // The user typed another prompt in the terminal; the CLI answered it.
    count = prompts
    f.screenOverride.set('p-atlas', '• ' + report + '\n' + CODEX_READY.replace('• hi\n', ''))
    for (let i = 0; i < 3; i++) { f.tick(5000); await settleTasks() }
    assert.equal(checks, prompts === 1 ? 1 : 0)
    if (prompts > 1) assert.match(f.hub.memberStates().find(m => m.paneId === 'p-atlas')?.hold?.text ?? '', /Another prompt was sent/)
    f.hub.stop(id)
    await settleTasks()
  })
}

test('without a transcript a reply after another prompt settles nothing by itself', () => {
  let count = 0
  const f = fixture(undefined, undefined, { prompts: () => count, sendPrompt(_, __, cb) { count++; cb?.(true, 'entered') } })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'first request')
  f.tick()
  count++
  f.hub.send(id, 'Atlas', 'user', 'DONE: the other one')
  f.tick(5000)
  assert.equal(m.deliveries?.['p-atlas'].state, 'unknown')
  assert.match(m.deliveries?.['p-atlas'].reason ?? '', /Another prompt was sent/)
})

test('a transcript that knows the prompt releases its Enter in the terminal', () => {
  let record: TurnRecord | undefined
  const confirmed: string[] = []
  const f = fixture(undefined, undefined, {
    turnRecord: p => p === 'p-atlas' ? record : undefined,
    confirmPrompt: (p, mark) => confirmed.push(p + mark),
    sendPrompt: (p, text, cb) => { f.typed.push({ id: p, text }); cb?.(p !== 'p-atlas', p === 'p-atlas' ? 'in_input' : 'entered') }
  })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'request')
  f.tick()
  assert.deepEqual(confirmed, [])
  const { text } = f.typed.at(-1)!
  record = { startedAt: f.now(), prompt: text, open: false, answer: 'the answer' }
  f.tick()
  assert.deepEqual(confirmed, ['p-atlas' + text.split('\n')[0]])
  assert.equal(m.status, 'answered')
})

test('silence is reported although the transcript still shows the turn before', () => {
  const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-atlas' ? { startedAt: 100, prompt: 'an old request', open: false, answer: 'old' } : undefined })
  const { id } = f.start()
  const [first, second] = ['one', 'two'].map(text => f.hub.send(id, 'user', 'Atlas', text))
  f.tick(20_000)
  assert.equal(first.deliveries?.['p-atlas'].state, 'sent')
  for (let i = 0; i < 3; i++) f.tick(20_000)
  assert.equal(first.deliveries?.['p-atlas'].state, 'silent')
  assert.equal(second.deliveries?.['p-atlas'].state, 'queued')
  assert.equal(f.hub.memberStates().find(m => m.paneId === 'p-atlas')?.checks, 1)
  assert.equal(f.hub.snapshot().messages.filter(m => m.to === 'user').length, 0, 'the old answer is not posted')
})

test('an old task report stays old after the newer one moved to the archive', () => {
  for (const others of [499, 501]) {
    const f = fixture()
    const { id } = f.start()
    f.status.set('p-lead', 'working')
    const newer = f.hub.send(id, 'Tasks', 'Lead', 'v2 done', undefined, false, { id: 't1', version: 2 })
    f.hub.read(id, 'Lead', { ids: [newer.seq!] })
    for (let i = 0; i < others; i++) f.hub.send(id, 'Lead', 'user', 'note ' + i)
    const r = fixture(structuredClone(f.hub.snapshot()))
    r.hub.resume(id)
    const before = r.hub.snapshot().messages.length
    r.hub.send(id, 'Tasks', 'Lead', 'v1 late', undefined, false, { id: 't1', version: 1 })
    r.tick(5000)
    assert.equal(r.hub.snapshot().messages.length, before, others + ' messages later')
    assert.ok(!r.typed.some(p => p.text.includes('v1 late')))
    const next = r.hub.send(id, 'Tasks', 'Lead', 'v3 done', undefined, false, { id: 't1', version: 3 })
    assert.ok(next.seq)
  }
})

test('a disk error while a task is typed again holds that task and refuses nobody else', async () => {
  let full = false, pastes = 0
  const f = fixture(undefined, undefined, {
    tasks: { ...taskDeps(), now: (): number => f.now() },
    checkpoint: () => { if (full) throw Error('disk full') },
    journal: () => {},
    sendPrompt(p, _, cb) {
      if (p !== 'p-atlas') return cb?.(true)
      pastes++
      cb?.(pastes > 1, pastes > 1 ? 'entered' : 'not_pasted')
    }
  })
  const { id } = f.start()
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Implement the parser' }])
  await settleTasks()
  f.status.set('p-atlas', 'idle')
  f.tick(); await settleTasks()
  assert.equal(pastes, 1)
  full = true
  const { messages: [m] } = f.hub.sendMany(id, 'Nova', 'Lead', '', 'DONE: saved in the journal')
  assert.ok(m.seq, 'the sender hears that the message was taken')
  for (let i = 0; i < 6; i++) f.tick(6000)
  assert.equal(pastes, 1)
  assert.equal(f.hub.memberStates().find(s => s.paneId === 'p-atlas')?.hold?.kind, 'save')
  assert.equal(f.notes.filter(n => n.includes('Cannot save delivery state')).length <= 2, true, 'one notice for each member, not one every few seconds')
  full = false
  f.tick(6000)
  assert.equal(pastes, 2)
  assert.equal(f.hub.tasksOf(id)[0].status, 'running')
  f.hub.stop(id)
  await settleTasks()
})

test('the recovery plan names exactly the messages that Resume types', () => {
  for (const outcome of ['in_input', 'cleared', 'edited', 'lost'] as const) {
    const f = fixture(undefined, undefined, { sendPrompt(p, _, cb) {
      if (p !== 'p-atlas') cb?.(true)
      else if (outcome !== 'lost') cb?.(false, outcome)
    } })
    const { id } = f.start()
    const first = f.hub.send(id, 'user', 'Atlas', 'first')
    f.status.set('p-atlas', 'working')
    const second = f.hub.send(id, 'user', 'Atlas', 'second')
    const r = fixture(structuredClone(f.hub.snapshot()), undefined, { resumed: () => true })
    const plan = r.hub.recovery(id)
    const atlas = plan.sessions.find(s => s.paneId === 'p-atlas')!
    r.hub.resume(id, plan)
    r.tick()
    const typed = r.typed.filter(p => p.id === 'p-atlas').map(p => p.text).join('\n')
    assert.deepEqual(atlas.messageIds, typed.includes('second') ? [second.id] : [], outcome)
    assert.equal(atlas.messageIds.length, outcome === 'lost' ? 0 : 1, outcome)
    assert.equal(atlas.briefing, atlas.messageIds.length ? 'notice' : 'none')
    assert.ok(!typed.includes('first'), 'what needs a check is never typed by itself')
    assert.ok(atlas.checkIds?.includes(first.id))
  }
})

test('an assignment to the whole team is not the answer to the user', () => {
  for (const to of ['all', 'Atlas, Nova', 'user, all']) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-lead' ? record : undefined })
    const { id } = f.start()
    f.tick()
    const asked = f.hub.send(id, 'user', 'Lead', 'What is left?')
    f.tick()
    record = { startedAt: f.now(), prompt: f.typed.filter(p => p.id === 'p-lead').at(-1)!.text, open: true }
    f.hub.sendMany(id, 'Lead', to, '', 'ASSIGN: look at the parser')
    record = { ...record, open: false, answer: 'Two parts are left.' }
    f.tick(); f.tick()
    assert.equal(asked.status, 'answered')
    const toUser = f.hub.snapshot().messages.filter(m => m.to === 'user')
    assert.equal(toUser.length, 1, to)
    assert.match(toUser[0].text, to.startsWith('user') ? /look at the parser/ : /Two parts are left/)
  }
})

test('a message to the whole team answers only the teammates it reaches', () => {
  for (const gone of [false, true]) {
    let record: TurnRecord | undefined
    const f = fixture(undefined, undefined, { turnRecord: p => p === 'p-atlas' ? record : undefined })
    const { id } = f.start()
    f.tick()
    const { messages: [asked] } = f.hub.sendMany(id, 'Nova', 'Atlas', '', 'QUESTION: which parser?')
    f.tick()
    record = { startedAt: f.now(), prompt: f.typed.filter(p => p.id === 'p-atlas').at(-1)!.text, open: true }
    if (gone) f.hub.onStatus('p-nova', 'exited')
    f.hub.sendMany(id, 'Atlas', 'all', '', 'DECISION: the new one')
    assert.equal(asked.status === 'answered', !gone)
  }
})

const limitPane = 'p-atlas'
const limitReason = 'Usage limit reached. It continues when the CLI does.'
function quotaFixture() {
  let startedAt = 1, prompts = 1, resumed = true
  let record: TurnRecord | undefined
  const f = fixture(undefined, undefined, {
    resumed: () => resumed,
    info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === limitPane ? startedAt : 1 }),
    turnRecord: pane => pane === limitPane ? record : undefined,
    prompts: () => prompts
  })
  const { id } = f.start()
  const send = (text: string) => f.hub.send(id, 'user', 'Atlas', text)
  const hold = () => f.hub.memberStates().find(m => m.paneId === limitPane)?.hold
  const typed = () => f.typed.filter(t => t.id === limitPane)
  const limit = (prompt: string) => {
    record = { startedAt: f.now(), prompt, open: false, endedAt: f.now(), aborted: true, limit: true }
    f.tick()
  }
  const next = (prompt: string, answer?: string) => {
    if (record?.open && prompt === record.prompt && answer) record = { ...record, open: false, answer, endedAt: f.now() }
    else {
      prompts++
      record = { startedAt: f.now(), prompt, open: !answer, answer }
    }
    f.tick()
  }
  const switchAccount = (resume = true) => { startedAt = f.now(); resumed = resume; prompts = 0; f.tick(0) }
  return { ...f, id, send, hold, typed, limit, next, switchAccount, skipPrompt: () => { prompts++ } }
}

for (const release of ['reset', 'process', 'other', 'resend']) {
  test('manual usage limit blocks all queued prompts until ' + release, () => {
    const f = quotaFixture()
    if (release === 'resend') {
      f.send('earlier')
      f.next(f.typed()[0].text)
      f.limit(f.typed()[0].text)
      f.next('unrelated', 'other')
    }
    const reset = f.now() + 10000
    if (release === 'reset') f.usages.set(limitPane, { agent: 'codex', context: 0, contextAt: 0, totals: emptyTotals(),
      quota: { at: f.now(), primary: { usedPercent: 100, resetsAt: reset } } })
    f.limit('manual')
    const before = f.typed().length
    f.send('queued')
    assert.equal(f.hold()?.kind, 'limit')
    if (release === 'reset') {
      assert.match(f.hold()!.text, /\d\d:\d\d/)
      f.tick(reset + 59999 - f.now())
    } else if (release === 'process') {
      f.switchAccount()
      f.tick(59999)
    } else f.tick(6 * 3600000)
    assert.equal(f.typed().length, before)
    if (release === 'other') f.next('another request', 'done')
    else if (release === 'resend') f.hub.resend(f.id, f.hub.snapshot().messages[0].id, limitPane)
    else f.tick(1)
    assert.equal(f.typed().length, before + 1)
    assert.notEqual(f.hold()?.kind, 'limit')
  })
}

for (const scenario of ['same', 'switched', 'different', 'exit', 'fresh', 'restart', 'expired']) {
  test('usage limit preserves one attempt until ' + scenario, () => {
    const f = quotaFixture()
    const m = f.send('please check')
    const delivery = () => m.deliveries![limitPane]
    const reset = f.now() + 10000
    if (scenario === 'expired') f.usages.set(limitPane, { agent: 'codex', context: 0, contextAt: 0, totals: emptyTotals(),
      quota: { at: f.now(), primary: { usedPercent: 100, resetsAt: reset } } })
    f.limit(f.typed()[0].text)
    f.send('second')
    f.tick(scenario === 'expired' ? 5000 : 6 * 3600000)
    assert.equal(f.typed().length, 1)
    assert.equal(delivery().state, 'working')
    assert.equal(delivery().reason, limitReason)
    assert.equal(f.hold()?.kind, 'limit')
    if (scenario === 'restart') {
      const r = fixture(structuredClone(f.hub.snapshot()), undefined, { resumed: () => true })
      assert.equal(r.hub.snapshot().messages[0].deliveries![limitPane].state, 'interrupted')
      assert.ok(r.hub.recovery(f.id).sessions.find(s => s.paneId === limitPane)?.checkIds?.includes(m.id))
      r.hub.resume(f.id)
      r.tick()
      assert.ok(!r.typed.some(t => t.text.includes('please check')))
      assert.equal(r.hub.snapshot().messages[0].deliveries![limitPane].state, 'interrupted')
    } else if (scenario === 'exit' || scenario === 'expired' || scenario === 'different' || scenario === 'fresh') {
      if (scenario === 'exit') f.hub.onStatus(limitPane, 'exited')
      else if (scenario === 'expired') f.tick(reset + 60000 - f.now())
      else if (scenario === 'fresh') {
        f.switchAccount(false)
        f.next('continue', 'new conversation')
      }
      else {
        f.next('continue something else', 'unrelated')
        f.next('continue', 'also unrelated')
      }
      assert.equal(delivery().state, 'interrupted')
      assert.equal(f.hub.snapshot().messages.filter(v => v.to === 'user').length, 0)
      if (scenario === 'expired') assert.equal(f.typed().length, 2)
    } else {
      if (scenario === 'switched') f.switchAccount()
      f.next('continue')
      assert.equal(delivery().reason, undefined)
      assert.equal(delivery().state, 'working')
      f.next('continue', 'finished')
      assert.equal(delivery().state, 'answered')
      assert.equal(delivery().attempts, 1)
      assert.equal(f.typed().length, 2)
    }
  })
}

for (const switched of ['never', 'after', 'before', 'before transcript available']) {
  test('usage limit preserves task and review until continue, account switch ' + switched + ' first poll', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const turns = new Map<string, TurnRecord>()
    const processes = new Map<string, number>()
    let checks = 0
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now(), verify: async () => {
        checks++
        return { status: 'passed', revision: 'rev', results: [{ command: 'mock', exitCode: 0, durationMs: 1, output: '' }] }
      } },
      resumed: pane => processes.has(pane),
      info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: processes.get(pane) ?? 1 }),
      turnRecord: pane => turns.get(pane)
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.', requestReview: true, checks: ['mock'] }])
    await settleTasks()
    const task = () => f.hub.tasksOf(id)[0]
    for (const pane of [limitPane, 'p-nova']) {
      const review = pane === 'p-nova'
      f.status.set(pane, 'idle')
      f.tick()
      await settleTasks()
      const prompt = f.typed.find(t => t.id === pane)!.text
      const interrupted = f.now()
      if (switched.startsWith('before')) processes.set(pane, interrupted + 1)
      if (switched === 'before transcript available') {
        f.tick(2000)
        await settleTasks()
        assert.equal(task().status, review ? 'reviewing' : 'running')
      }
      turns.set(pane, { startedAt: interrupted, prompt, open: false, aborted: true, limit: true, endedAt: interrupted })
      f.tick()
      await settleTasks()
      for (let i = 0; i < (switched.startsWith('before') ? 1 : 6); i++) {
        const elapsed = switched.startsWith('before') ? 3000 : 3600000
        t.mock.timers.tick(elapsed)
        f.tick(elapsed)
        await settleTasks()
        assert.equal(checks, review ? 1 : 0)
        assert.equal(task().status, review ? 'reviewing' : 'running')
        assert.equal(task().review, undefined)
        assert.match(task().note ?? '', /reached its usage limit/)
      }
      if (switched === 'after') {
        processes.set(pane, f.now())
        turns.delete(pane)
        f.tick(3000)
        await settleTasks()
        assert.equal(task().status, review ? 'reviewing' : 'running')
      }
      const answer = review ? 'APPROVED\nVerified' : 'RESULT: done\nCHANGED: parser.ts\nCHECKED: mock\nNOTES: none'
      turns.set(pane, { startedAt: f.now(), prompt: 'continue', open: false, answer })
      f.tick()
      await settleTasks()
    }
    assert.equal(task().status, 'awaiting_lead')
    assert.equal(task().review?.status, 'valid')
    assert.equal(checks, 1)
    assert.equal(task().attempts, 1)
    f.hub.stop(id)
  })
}

test('a skipped manual prompt breaks the link to continue even with only the latest turn available', () => {
  const f = quotaFixture()
  const m = f.send('please check')
  f.limit(f.typed()[0].text)
  f.skipPrompt()
  f.next('continue', 'the answer to a different question')
  assert.equal(m.deliveries![limitPane].state, 'interrupted')
  assert.equal(f.hub.snapshot().messages.filter(v => v.to === 'user').length, 0)
})

test('a tool reply in the continued turn answers the original request once', () => {
  const f = quotaFixture()
  const m = f.send('please check')
  f.limit(f.typed()[0].text)
  f.next('continue')
  f.hub.send(f.id, 'Atlas', 'user', 'Tool reply')
  f.next('continue', 'end of turn')
  assert.equal(m.deliveries![limitPane].state, 'answered')
  assert.equal(f.hub.snapshot().messages.filter(v => v.to === 'user').length, 1)
})

for (const mode of ['fast', 'another turn', 'another session', 'twice']) {
  test('continue between transcript polls: ' + mode, () => {
    let state = newUsageState('codex')
    const f = fixture(undefined, undefined, { turnRecord: pane => pane === limitPane ? state.turn : undefined })
    const { id } = f.start()
    const m = f.hub.send(id, 'user', 'Atlas', 'please check')
    let at = f.now()
    const row = (type: string, payload: object) => applyLine(state, { type, payload, timestamp: new Date(at++).toISOString() })
    const turn = (text: string, limit = false) => {
      row('event_msg', { type: 'task_started' })
      row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
      row('event_msg', { type: 'task_complete', ...(limit ? { error: { codex_error_info: 'usage_limit_exceeded' } } : { last_agent_message: 'done' }) })
    }
    turn(f.typed.at(-1)!.text, true)
    if (mode !== 'fast') f.tick()
    if (mode === 'another session') state = newUsageState('codex')
    if (mode === 'another turn') turn('unrelated')
    if (mode === 'twice') turn('continue', true)
    turn('continue')
    f.tick()
    const related = mode === 'fast' || mode === 'twice'
    assert.equal(m.deliveries![limitPane].state, related ? 'answered' : 'interrupted')
    assert.equal(f.hub.snapshot().messages.filter(v => v.to === 'user').length, related ? 1 : 0)
  })
}

test('a limit detected while the task CLI is starting prevents even the initial paste', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let turn: TurnRecord | undefined
  const f = fixture(undefined, undefined, {
    tasks: { ...taskDeps(), now: (): number => f.now() },
    turnRecord: pane => pane === limitPane ? turn : undefined
  })
  const { id } = f.start()
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.', checks: ['mock'] }])
  await settleTasks()
  assert.equal(f.status.get(limitPane), 'starting')
  turn = { startedAt: f.now(), prompt: 'manual', open: false, aborted: true, limit: true, endedAt: f.now() }
  f.status.set(limitPane, 'idle')
  f.tick()
  await settleTasks()
  t.mock.timers.tick(6 * 3600000)
  f.tick(6 * 3600000)
  await settleTasks()
  assert.equal(f.typed.filter(t => t.id === limitPane).length, 0)
  assert.match(f.hub.tasksOf(id)[0].note ?? '', /usage limit/)
  turn = { startedAt: f.now(), prompt: 'manual after reset', open: false, answer: 'done' }
  f.tick()
  assert.equal(f.typed.filter(t => t.id === limitPane).length, 1)
  f.hub.stop(id)
  await settleTasks()
})

for (const marker of ['', '› ']) test('releasing a usage limit never answers a terminal dialog ' + marker, () => {
  const f = quotaFixture()
  f.limit('manual')
  f.screenOverride.set(limitPane, [
    '■ Your workspace is out of credits. Ask your workspace owner to refill in order', 'to continue.', '',
    'Usage limit reached', 'Request a limit increase from your owner to continue using codex. Request', 'increase?', '',
    marker + '1. Yes (y)', '', 'enter select · esc back'
  ].join('\n'))
  f.send('queued')
  assert.match(f.hold()?.text ?? '', /dialog/)
  f.switchAccount()
  f.tick(60000)
  assert.equal(f.hold()?.kind, 'dialog')
  assert.equal(f.typed().length, 0)
  f.screenOverride.delete(limitPane)
  f.tick()
  assert.equal(f.typed().length, 1)
})

test('idle during a transcript refresh cannot drain the queue before a manual limit arrives', () => {
  let refreshing = false, turn: TurnRecord | undefined
  const f = fixture(undefined, undefined, {
    turnRefreshing: (pane: string) => pane === limitPane && refreshing,
    turnRecord: pane => pane === limitPane ? turn : undefined
  })
  const { id } = f.start()
  f.status.set(limitPane, 'working')
  f.hub.send(id, 'user', 'Atlas', 'queued')
  f.status.set(limitPane, 'idle')
  refreshing = true
  f.hub.onStatus(limitPane, 'idle')
  f.tick()
  turn = { startedAt: f.now(), prompt: 'manual', open: false, aborted: true, limit: true }
  refreshing = false
  f.tick()
  assert.equal(f.typed.filter(t => t.id === limitPane).length, 0)
  assert.equal(f.hub.memberStates().find(m => m.paneId === limitPane)?.hold?.kind, 'limit')
})

const quotaOf = (at: number, primary: object, secondary?: object) => ({ agent: 'codex' as const, context: 0, contextAt: 0, totals: emptyTotals(),
  quota: { at, primary: primary as { usedPercent: number }, ...(secondary ? { secondary: secondary as { usedPercent: number } } : {}) } })

test('a CLI that still refuses after the reset time gets one prompt, not the whole queue', () => {
  const f = quotaFixture()
  const reset = f.now() + 10000
  f.usages.set(limitPane, quotaOf(f.now(), { usedPercent: 100, resetsAt: reset }))
  f.limit('manual')
  const sent = [f.send('first')]
  f.tick(reset + 60000 - f.now())
  assert.equal(f.typed().length, 1)
  // Out of credits: refused again, and the last known reset time lies before this refusal.
  let refused = 0
  for (let i = 0; i < 12; i++) {
    sent.push(f.send('later ' + i))
    if (refused < f.typed().length) f.limit(f.typed()[refused++].text)
    f.status.set(limitPane, 'idle')
    f.tick(3600000)
  }
  assert.equal(f.typed().length, 1)
  assert.equal(f.hold()?.kind, 'limit')
  assert.equal(f.hold()?.text, 'Usage limit reached.')
  assert.equal(sent[0].deliveries![limitPane].state, 'working')
  assert.ok(sent.slice(1).every(m => m.deliveries![limitPane].state === 'queued'))
  f.next('continue')
  f.next('continue', 'finished')
  assert.equal(sent[0].deliveries![limitPane].state, 'answered')
  assert.equal(f.typed().length, 2)
})

test('the window that is used up decides when a usage limit ends', () => {
  const f = quotaFixture()
  const at = f.now(), week = at + 7 * 24 * 3600000
  f.usages.set(limitPane, quotaOf(at, { usedPercent: 40, resetsAt: at + 10000 }, { usedPercent: 100, resetsAt: week }))
  f.limit('manual')
  f.send('queued')
  f.tick(24 * 3600000)
  assert.equal(f.typed().length, 0)
  assert.equal(f.hold()?.kind, 'limit')
  f.tick(week + 60000 - f.now())
  assert.equal(f.typed().length, 1)
})

test('cancelling a task that waits for a usage limit frees its member without a paste into the refusing CLI', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let turn: TurnRecord | undefined
  const f = fixture(undefined, undefined, {
    tasks: { ...taskDeps(), now: (): number => f.now() },
    turnRecord: pane => pane === limitPane ? turn : undefined
  })
  const { id } = f.start()
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.', checks: ['mock'] }])
  await settleTasks()
  f.status.set(limitPane, 'idle')
  f.tick()
  await settleTasks()
  const typed = () => f.typed.filter(p => p.id === limitPane)
  assert.equal(typed().length, 1)
  turn = { startedAt: f.now(), prompt: typed()[0].text, open: false, aborted: true, limit: true, endedAt: f.now() }
  f.tick()
  await settleTasks()
  const m = f.hub.send(id, 'user', 'Atlas', 'after the task')
  f.hub.cancelTask(id, f.hub.tasksOf(id)[0].id)
  await settleTasks()
  f.tick(3600000)
  await settleTasks()
  assert.equal(f.hub.tasksOf(id)[0].status, 'cancelled')
  assert.equal(typed().length, 1)
  assert.equal(f.hub.memberStates().find(s => s.paneId === limitPane)?.hold?.kind, 'limit')
  turn = { startedAt: f.now(), prompt: 'by hand', open: false, answer: 'done', endedAt: f.now() }
  f.tick(3000)
  await settleTasks()
  assert.equal(typed().length, 2)
  assert.match(typed()[1].text, /after the task/)
  assert.equal(m.deliveries![limitPane].state, 'sent')
  f.hub.stop(id)
  await settleTasks()
})

test('a continued turn whose transcript disappears asks for a look instead of holding the member silently', () => {
  let record: TurnRecord | undefined
  const f = fixture(undefined, undefined, { turnRecord: pane => pane === limitPane ? record : undefined, prompts: () => 1 })
  const { id } = f.start()
  const m = f.hub.send(id, 'user', 'Atlas', 'please check')
  const prompt = f.typed.at(-1)!.text
  record = { startedAt: f.now(), prompt, open: false, aborted: true, limit: true, endedAt: f.now() }
  f.tick()
  record = { startedAt: f.now(), prompt: 'continue', open: true, continuationOf: { startedAt: record.startedAt, prompt } }
  f.tick()
  assert.equal(m.deliveries![limitPane].state, 'working')
  record = undefined
  for (let i = 0; i < 40; i++) f.tick(3000)
  assert.equal(m.deliveries![limitPane].state, 'silent')
  assert.equal(f.hub.memberStates().find(s => s.paneId === limitPane)?.hold?.kind, 'unconfirmed')
})

for (const continued of [true, false]) {
  test('after the reset a task waits for the app to read the limits again, then ends by itself, continued=' + continued, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let turn: TurnRecord | undefined
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now() },
      turnRecord: pane => pane === limitPane ? turn : undefined
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.' }])
    await settleTasks()
    f.status.set(limitPane, 'idle')
    f.tick()
    await settleTasks()
    const task = () => f.hub.tasksOf(id)[0]
    const reset = f.now() + 3600000
    f.usages.set(limitPane, quotaOf(f.now(), { usedPercent: 100, resetsAt: reset }))
    turn = { startedAt: f.now(), prompt: f.typed.find(p => p.id === limitPane)!.text, open: false, aborted: true, limit: true, endedAt: f.now() }
    f.tick()
    await settleTasks()
    f.tick(reset + 10 * 60000 - f.now())
    await settleTasks()
    assert.equal(task().status, 'running')
    if (continued) turn = { startedAt: f.now(), prompt: 'continue', open: false, answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: mock\nNOTES: none' }
    f.tick(60000)
    await settleTasks()
    assert.equal(task().status, continued ? 'awaiting_lead' : 'failed')
    assert.equal(task().evidence !== undefined, continued)
    if (!continued) assert.match(task().note ?? '', /ended without a report/)
    f.hub.stop(id)
    await settleTasks()
  })
}

test('a window that is used up without a known reset time is not answered by the other window', () => {
  for (const week of [{ usedPercent: 100 }, { usedPercent: 100, resetsAt: 1 }]) {
    const f = quotaFixture()
    f.usages.set(limitPane, quotaOf(f.now(), { usedPercent: 30, resetsAt: f.now() + 10000 }, week))
    f.limit('manual')
    f.send('queued')
    for (let i = 0; i < 10; i++) f.tick(3600000)
    assert.equal(f.typed().length, 0)
    assert.equal(f.hold()?.text, 'Usage limit reached.')
  }
})

test('a newer reading of the limits replaces the reset time in both directions', () => {
  for (const later of [true, false]) {
    const f = quotaFixture()
    const soon = f.now() + 10000, week = f.now() + 7 * 24 * 3600000
    const hour = quotaOf(f.now(), { usedPercent: 100, resetsAt: soon }, { usedPercent: 50, resetsAt: week })
    const full = quotaOf(f.now(), { usedPercent: 50, resetsAt: soon }, { usedPercent: 100, resetsAt: week })
    f.usages.set(limitPane, later ? hour : full)
    f.limit('manual')
    f.send('queued')
    f.usages.set(limitPane, later ? full : hour)
    f.tick(3000)
    // An account switch forgets the numbers of the old account, not what is known about this refusal.
    f.usages.delete(limitPane)
    f.tick(soon + 60000 - f.now())
    assert.equal(f.typed().length, later ? 0 : 1)
  }
})

for (const cached of ['an older closed turn', 'nothing']) {
  test('an account switch right after Enter keeps the task while the transcript still shows ' + cached, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let turn: TurnRecord | undefined, startedAt = 1
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now() }, resumed: () => true,
      info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === limitPane ? startedAt : 1 }),
      turnRecord: pane => pane === limitPane ? turn : undefined
    })
    if (cached !== 'nothing') turn = { startedAt: f.now() - 60000, prompt: 'before', open: false, answer: 'done', endedAt: f.now() - 50000 }
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.' }])
    await settleTasks()
    f.status.set(limitPane, 'idle')
    f.tick()
    await settleTasks()
    const prompt = f.typed.find(p => p.id === limitPane)!.text, at = f.now()
    startedAt = f.now() + 1
    f.tick(3000)
    await settleTasks()
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    turn = { startedAt: f.now(), prompt: 'continue', open: false, continuationOf: { startedAt: at, prompt },
      answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: mock\nNOTES: none' }
    f.tick(3000)
    await settleTasks()
    assert.equal(f.hub.tasksOf(id)[0].status, 'awaiting_lead')
    assert.equal(f.typed.filter(p => p.id === limitPane).length, 1)
    f.hub.stop(id)
    await settleTasks()
  })
}

for (const switched of [true, false]) {
  test('a task held by the limit dialog before its first paste is typed once the CLI takes prompts, account switch ' + switched, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let turn: TurnRecord | undefined, startedAt = 1
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now() }, resumed: () => true,
      info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === limitPane ? startedAt : 1 }),
      turnRecord: pane => pane === limitPane ? turn : undefined
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.' }])
    await settleTasks()
    assert.equal(f.status.get(limitPane), 'starting')
    turn = { startedAt: f.now(), prompt: 'manual', open: false, aborted: true, limit: true, endedAt: f.now() }
    f.screenOverride.set(limitPane, ['Usage limit reached', 'Request a limit increase from your owner to continue using codex. Request', 'increase?', '',
      '› 1. Yes (y)', '', 'enter select · esc back'].join('\n'))
    f.status.set(limitPane, 'idle')
    for (let i = 0; i < 6; i++) {
      f.tick(3600000)
      await settleTasks()
    }
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    assert.match(f.hub.tasksOf(id)[0].note ?? '', /usage limit/)
    assert.equal(f.typed.filter(p => p.id === limitPane).length, 0)
    f.screenOverride.delete(limitPane)
    if (switched) startedAt = f.now()
    else turn = { startedAt: f.now(), prompt: 'by hand', open: false, answer: 'done', endedAt: f.now() }
    f.tick(3000)
    await settleTasks()
    f.tick(60000)
    await settleTasks()
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    assert.equal(f.typed.filter(p => p.id === limitPane).length, 1)
    f.hub.stop(id)
    await settleTasks()
  })
}

test('a resumed swarm types nothing before the transcript of each terminal was read', async () => {
  const f = quotaFixture()
  f.send('cut by the limit')
  f.limit(f.typed()[0].text)
  f.send('waiting')
  let record: TurnRecord | undefined, read!: () => void
  const reads = new TurnReads(() => new Promise<void>(done => { read = done }), pane => r.hub.pump(pane))
  const r: ReturnType<typeof fixture> = fixture(structuredClone(f.hub.snapshot()), undefined, {
    resumed: () => true, turnRecord: pane => pane === limitPane ? record : undefined,
    turnRefreshing: pane => pane === limitPane && reads.pending(pane, 1)
  })
  r.hub.resume(f.id)
  r.tick()
  assert.equal(r.typed.filter(p => p.id === limitPane).length, 0)
  record = { startedAt: 5, prompt: 'cut', open: false, aborted: true, limit: true, endedAt: 6 }
  read()
  await settleTasks()
  r.tick()
  assert.equal(r.typed.filter(p => p.id === limitPane).length, 0)
  assert.equal(r.hub.memberStates().find(m => m.paneId === limitPane)?.hold?.kind, 'limit')
  record = { startedAt: r.now(), prompt: 'by hand', open: false, answer: 'done' }
  r.tick()
  assert.match(r.typed.find(p => p.id === limitPane)?.text ?? '', /waiting/)
})

test('a newer reading of the limits holds the member again after the old reset time, but not after a Resend', () => {
  for (const resend of [false, true]) for (const known of [true, false]) {
    const f = quotaFixture()
    const m = f.send('cut')
    const reset = f.now() + 10000, week = f.now() + 7 * 24 * 3600000
    f.usages.set(limitPane, quotaOf(f.now(), { usedPercent: 100, resetsAt: reset }))
    f.limit(f.typed()[0].text)
    f.tick(reset + 60000 - f.now())
    assert.equal(m.deliveries![limitPane].state, 'interrupted')
    f.usages.set(limitPane, quotaOf(f.now(), { usedPercent: 0, resetsAt: reset }, { usedPercent: 100, ...(known ? { resetsAt: week } : {}) }))
    f.status.set(limitPane, 'idle')
    if (resend) f.hub.resend(f.id, m.id, limitPane)
    else f.send('next')
    f.tick(3000)
    assert.equal(f.typed().length, resend ? 2 : 1)
    if (resend) continue
    assert.equal(f.hold()?.kind, 'limit')
    f.tick(week + 60000 - f.now())
    assert.equal(f.typed().length, known ? 2 : 1)
  }
})

test('an account switch waits for a transcript reading that is still running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let turn: TurnRecord | undefined, startedAt = 1, reading = false
  const f = fixture(undefined, undefined, {
    tasks: { ...taskDeps(), now: (): number => f.now() }, resumed: () => true,
    info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === limitPane ? startedAt : 1 }),
    turnRecord: pane => pane === limitPane ? turn : undefined, turnRefreshing: pane => pane === limitPane && reading
  })
  const { id } = f.start()
  f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.' }])
  await settleTasks()
  f.status.set(limitPane, 'idle')
  f.tick()
  await settleTasks()
  const prompt = f.typed.find(p => p.id === limitPane)!.text, at = f.now()
  startedAt = f.now() + 1
  reading = true
  f.tick(120000)
  await settleTasks()
  assert.equal(f.hub.tasksOf(id)[0].status, 'running')
  reading = false
  turn = { startedAt: f.now(), prompt: 'continue', open: false, continuationOf: { startedAt: at, prompt }, answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: mock\nNOTES: none' }
  f.tick(3000)
  await settleTasks()
  assert.equal(f.hub.tasksOf(id)[0].status, 'awaiting_lead')
  f.hub.stop(id)
  await settleTasks()
})

for (const cause of ['reset', 'process']) for (const seconds of [59, 61, 120, 600]) {
  test('a cut task that is first read ' + seconds + ' s after the ' + cause + ' still waits for its continuation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let turn: TurnRecord | undefined, startedAt = 1
    const f = fixture(undefined, undefined, {
      tasks: { ...taskDeps(), now: (): number => f.now() }, resumed: () => true,
      info: pane => ({ agent: pane === limitPane ? 'codex' : 'claude', cwd: 'D:/x', startedAt: pane === limitPane ? startedAt : 1 }),
      turnRecord: pane => pane === limitPane ? turn : undefined
    })
    const { id } = f.start()
    f.hub.createTasks(id, 'Lead', [{ title: 'Parser', execution: 'delegated', spec: 'Write it.' }])
    await settleTasks()
    f.status.set(limitPane, 'idle')
    f.tick()
    await settleTasks()
    const at = f.now()
    turn = { startedAt: at, prompt: f.typed.find(p => p.id === limitPane)!.text, open: false, aborted: true, limit: true, endedAt: at }
    if (cause === 'process') startedAt = at + 1
    else f.usages.set(limitPane, quotaOf(at, { usedPercent: 100, resetsAt: at + 1 }))
    f.tick(seconds * 1000)
    await settleTasks()
    f.tick(3000)
    await settleTasks()
    assert.equal(f.hub.tasksOf(id)[0].status, 'running')
    assert.match(f.hub.tasksOf(id)[0].note ?? '', /usage limit/)
    turn = { startedAt: f.now(), prompt: 'continue', open: false, answer: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: mock\nNOTES: none' }
    f.tick(3000)
    await settleTasks()
    assert.equal(f.hub.tasksOf(id)[0].status, 'awaiting_lead')
    f.hub.stop(id)
    await settleTasks()
  })
}

for (const phase of ['verify', 'review', 'merge', 'merge busy', 'merge snapshot'] as const) {
  test('Stop during ' + phase + ' prevents late completion, retry and further work after restart', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let merges = 0, checks = 0, reads = 0, reviewing = false
    let disk!: SwarmSnapshot
    const tasks: NonNullable<SwarmDeps['tasks']> = {
      ...taskDeps(),
      verify: async () => {
        checks++
        await pending
        return { status: 'passed', results: [{ command: 'check', exitCode: 0, durationMs: 1, output: '' }], revision: 'rev' }
      },
      rootDiff: async () => { reviewing = true; await pending; return 'diff' },
      snapshot: async () => {
        reads++
        if (phase === 'merge snapshot' && merges) await pending
        return 'rev'
      },
      merge: async () => {
        merges++
        if (phase !== 'merge snapshot') await pending
        if (phase === 'merge busy' && merges === 1) throw Error('another task is being merged')
        return { taskCommit: 'sha', mergedCommit: 'commit' }
      }
    }
    const f = fixture(undefined, undefined, { tasks, checkpoint: data => { disk = structuredClone(data) } })
    const { id } = f.start()
    const [task] = f.hub.createTasks(id, 'Lead', [{
      title: 'Build', spec: 'Build it', acceptance: ['ok'], checks: phase === 'verify' ? ['check'] : []
    }])
    if (phase.startsWith('merge')) task.worktree = { path: 'tree', repositoryPath: 'repo', branch: 'task', baseCommit: 'base', baseBranch: 'main' }
    const decision = f.hub.decideTask(id, 'Lead', {
      action: phase === 'review' ? 'review' : 'accept', id: task.id, expected_version: task.version!, reason: 'test',
      revision: 'rev', evidence: [{ criterion: 'ok', evidence: 'checked' }]
    })
    await settleTasks()
    assert.equal(checks, Number(phase === 'verify'))
    assert.equal(reviewing, phase === 'review')
    assert.equal(merges, Number(phase.startsWith('merge')))
    const before = { merges, reads, checks }
    f.hub.stop(id)
    release()
    const result = await decision
    await settleTasks()
    assert.deepEqual({ merges, reads, checks }, before)
    assert.equal(result.accepted, undefined)
    if (phase.startsWith('merge')) {
      assert.equal(result.status, 'awaiting_lead')
      assert.equal(result.interruption?.phase, 'merging')
      if (phase !== 'merge busy') assert.equal(result.worktree?.taskCommit, 'sha')
    }
    assert.equal(f.restarts.length, 0)
    assert.equal(f.typed.length, 1)
    const restored = fixture(disk, undefined, { tasks })
    restored.tick()
    await settleTasks()
    assert.throws(() => restored.hub.resume(id), /interrupted/)
    assert.deepEqual({ merges, reads, checks }, before)
    assert.equal(restored.typed.length, 0)
  })
}

function crashFixture() {
  let disk!: SwarmSnapshot
  let full = false
  const f = fixture(undefined, undefined, {
    tasks: taskDeps(),
    journal(messages) {
      const next = new Map(disk.messages.map(m => [m.id, m]))
      for (const m of messages) next.set(m.id, structuredClone(m))
      disk.messages = [...next.values()]
    },
    checkpoint(data) {
      if (full) throw Error('disk full')
      disk = structuredClone(data)
    }
  })
  f.status.set('p-lead', 'working')
  f.status.set('p-atlas', 'working')
  const { id } = f.start()
  return { ...f, id, disk: () => disk, saveNow: () => { disk = structuredClone(f.hub.snapshot()) }, fail: (value: boolean) => { full = value } }
}

test('Stop can be repeated after a failed checkpoint, even when abandoning recovery', () => {
  const f = crashFixture()
  f.hub.send(f.id, 'user', 'Lead', 'hold')
  let failed = true, disk!: SwarmSnapshot
  const r = fixture(f.disk(), undefined, { checkpoint(data) {
    if (failed) throw Error('rename')
    disk = structuredClone(data)
  } })
  assert.ok(r.hub.getSwarm(f.id)?.interrupted)
  const result = r.hub.stop(f.id)
  assert.equal(result.saved, false)
  assert.ok(!result.saved && result.reason && result.reason === r.hub.getSwarm(f.id)?.unsaved?.text)
  assert.throws(() => r.hub.resume(f.id), /interrupted/)
  failed = false
  assert.deepEqual(r.hub.stop(f.id), { saved: true })
  assert.equal(r.hub.getSwarm(f.id)?.unsaved, undefined)
  assert.deepEqual(r.hub.stop(f.id), { saved: true })
  assert.equal(disk.swarms[0].interrupted, undefined)
  assert.equal(disk.swarms[0].unsaved, undefined)
  assert.equal(disk.messages[0].deliveries!['p-lead'].state, 'dropped')
})

test('Stop of A blocks immediately even on failure and the next full checkpoint for B clears A’s warning', () => {
  const f = crashFixture()
  f.status.set('b', 'working')
  const b = f.hub.start({ workspaceId: 'b', root: 'D:/b', mission: 'B', members: [
    { paneId: 'b', name: 'B', agent: 'claude', role: 'coordinator' }
  ] })
  f.hub.send(f.id, 'user', 'Lead', 'A only')
  const msg = f.hub.send(b.id, 'user', 'B', 'B only')
  f.fail(true)
  assert.equal(f.hub.stop(f.id).saved, false)
  assert.ok(f.hub.getSwarm(f.id)?.unsaved)
  assert.throws(() => f.hub.send(f.id, 'user', 'Lead', 'another'), /not running/)
  f.status.set('p-lead', 'idle')
  f.tick()
  assert.equal(f.typed.length, 0)
  assert.equal(msg.deliveries!.b.state, 'queued')
  f.events.length = 0
  f.fail(false)
  f.status.set('b', 'idle')
  f.tick()
  assert.equal(f.typed.length, 1)
  assert.match(f.typed[0].text, /B only/)
  assert.equal(f.hub.getSwarm(f.id)?.unsaved, undefined)
  assert.ok(f.events.some(e => e.type === 'swarm' && e.swarm.id === f.id && !e.swarm.unsaved))
  assert.equal(f.disk().swarms[0].status, 'stopped')
  assert.equal(f.disk().swarms[0].unsaved, undefined)
})

test('Stop on the last exit checkpoints without another message or IPC call', () => {
  const f = crashFixture()
  for (const pane of ['p-lead', 'p-atlas', 'p-nova']) f.hub.onStatus(pane, 'exited')
  assert.equal(f.disk().swarms[0].status, 'stopped')
})

test('Stop keeps proof of an unfinished paste; a late receipt cannot change a reused pane', () => {
  let receipt!: OnSubmit, eligible!: () => boolean, disk!: SwarmSnapshot
  const f = fixture(undefined, undefined, {
    checkpoint(data) { disk = structuredClone(data) },
    info: id => ({ startedAt: 42, cwd: 'D:/x', agent: id === 'p-atlas' ? 'codex' : 'claude' }),
    sendPrompt(id, _text, cb, options) {
      if (id !== 'p-atlas') return cb?.(true)
      receipt = cb!
      eligible = (options as { isCurrent: () => boolean }).isCurrent
    }
  })
  const { id } = f.start()
  const msg = f.hub.send(id, 'Lead', 'Atlas', 'in flight')
  const mark = msg.deliveries!['p-atlas'].mark
  assert.ok(mark)
  assert.ok(eligible())
  f.hub.stop(id)
  const proof = disk.messages[0].deliveries!['p-atlas']
  assert.equal(proof.state, 'unknown')
  assert.ok(proof.reason)
  assert.equal(proof.mark, mark)
  assert.equal(proof.process, 42)
  const r = fixture(disk)
  assert.deepEqual(r.hub.snapshot().messages[0].deliveries!['p-atlas'], proof)
  f.start()
  assert.equal(eligible(), false)
  receipt(true)
  f.tick()
  assert.deepEqual(msg.deliveries!['p-atlas'], proof)
})

for (const via of ['cancelTask', 'cancel_tasks', 'decide_task'] as const) {
  test(via + ' followed by process loss cannot run the cancelled task on Resume', async () => {
    const f = crashFixture()
    const [task] = f.hub.createTasks(f.id, 'Lead', [{ title: 'Old work', spec: 'Build', assignee: 'Atlas' }])
    assert.equal(task.status, 'queued')
    f.saveNow()
    if (via === 'cancelTask') f.hub.cancelTask(f.id, task.id)
    else if (via === 'decide_task') await f.hub.decideTask(f.id, 'Lead', { action: 'cancel', id: task.id, expected_version: task.version!, reason: 'stop' })
    else {
      const result = await swarmToolHandler(() => f.hub)({} as MainContext, 'p-lead', 'cancel_tasks', { all_queued: true })
      assert.match(result!.text, /Cancelled/)
    }
    let starts = 0
    const r = fixture(f.disk(), undefined, { tasks: { ...taskDeps(), prepare: async () => { starts++; return undefined } } })
    r.hub.resume(f.id)
    r.tick()
    assert.equal(starts, 0)
    assert.equal(r.hub.tasksOf(f.id)[0].status, 'cancelled')
    r.hub.stop(f.id)
  })
}

for (const via of ['cancelTask', 'decide_task'] as const) {
  test('Stop barrier reports a failed cancellation checkpoint via ' + via, async () => {
    const f = crashFixture()
    const [task] = f.hub.createTasks(f.id, 'Lead', [{ title: 'Old work', spec: 'Build', assignee: 'Atlas' }])
    f.saveNow()
    f.fail(true)
    const cancel = async (): Promise<void> => {
      if (via === 'cancelTask') f.hub.cancelTask(f.id, task.id)
      else await f.hub.decideTask(f.id, 'Lead', { action: 'cancel', id: task.id,
        expected_version: f.hub.tasksOf(f.id)[0].version!, reason: 'stop' })
    }
    await assert.rejects(cancel, /cancelled.*session.*not saved.*retry.*disk full/i)
    assert.equal(f.hub.tasksOf(f.id)[0].status, 'cancelled')
    assert.equal(f.disk().tasks![0].status, 'queued')
    f.fail(false)
    await cancel()
    assert.equal(f.disk().tasks![0].status, 'cancelled')
  })
}

test('remove of an interrupted team cannot restore its queue, and a disk failure allows retry', () => {
  const f = crashFixture()
  f.hub.send(f.id, 'user', 'Lead', 'obsolete')
  let disk = f.disk(), fail = true
  const r = fixture(disk, undefined, { checkpoint(data) {
    if (fail) throw Error('disk full')
    disk = structuredClone(data)
  } })
  assert.throws(() => r.hub.remove(f.id), /disk full/)
  assert.ok(r.hub.getSwarm(f.id))
  fail = false
  r.hub.remove(f.id)
  assert.equal(fixture(disk).hub.getSwarm(f.id), undefined)
  assert.equal(disk.messages.length, 0)
})

for (const action of ['settle', 'resend'] as const) {
  test(action + ' cannot repeat a paste after a crash before the next save', () => {
    let disk!: SwarmSnapshot, pastes = 0
    const f = fixture(undefined, undefined, {
      checkpoint(data) { disk = structuredClone(data) },
      sendPrompt(id, _text, cb) {
        if (id !== 'p-atlas') return cb?.(true)
        pastes++
        cb?.(false, 'in_input')
      }
    })
    const { id } = f.start()
    const msg = f.hub.send(id, 'Lead', 'Atlas', 'probe')
    if (action === 'settle') f.hub.settle(id, msg.id, 'p-atlas', false)
    else f.hub.resend(id, msg.id, 'p-atlas')
    assert.equal(pastes, action === 'resend' ? 2 : 1)
    const r = fixture(disk)
    r.hub.resume(id)
    r.tick()
    assert.equal(r.typed.filter(t => t.id === 'p-atlas').length, 0)
    assert.equal(r.hub.snapshot().messages[0].deliveries!['p-atlas'].state, 'unknown')
  })
}

test('setBudget pauses existing work without duplicating it across restart', () => {
  const f = crashFixture()
  f.usages.set('p-lead', spent(8))
  f.hub.send(f.id, 'Lead', 'Atlas', 'budget-probe')
  f.saveNow()
  f.hub.setBudget(f.id, { usd: 4 })
  assert.ok(f.hub.getSwarm(f.id)?.paused)
  const r = fixture(f.disk())
  r.hub.resume(f.id)
  r.tick()
  const received = r.typed.filter(t => t.text.includes('budget-probe') && t.id === 'p-atlas')
  assert.equal(received.length, r.hub.getSwarm(f.id)?.paused ? 0 : 1)
})

test('Stop cannot leave an unlinked queued message from older saves in the recovery count', () => {
  const f = crashFixture()
  f.hub.send(f.id, 'user', 'Lead', 'legacy')
  const disk = f.disk()
  delete disk.messages[0].deliveries
  delete disk.messages[0].pendingPaneIds
  const r = fixture(disk, undefined, { checkpoint() {} })
  assert.equal(r.hub.recovery(f.id).unlinked, 1)
  r.hub.stop(f.id)
  assert.equal(r.hub.recovery(f.id).unlinked, 0)
  assert.equal(r.hub.snapshot().messages[0].status, 'dropped')
})

test('abandoning a saved task between report and release never writes to a reused terminal', () => {
  const f = crashFixture()
  const [task] = f.hub.createTasks(f.id, 'Lead', [{ title: 'Old work', spec: 'Build', assignee: 'Atlas' }])
  task.workerId = 'p-atlas'
  task.status = 'awaiting_lead'
  const writes: string[] = []
  const r = fixture(structuredClone(f.hub.snapshot()), undefined, {
    tasks: taskDeps(), checkpoint() {}, write: id => writes.push(id)
  })
  r.start()
  r.hub.stop(f.id)
  assert.deepEqual(writes, [])
})
