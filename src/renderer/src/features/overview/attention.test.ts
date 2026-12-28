import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Task, Workspace } from '@shared/types'
import type { SwarmTask } from '@shared/features/swarm'
import type { Routine, RoutineRun } from '@shared/features/routines'
import type { AgentQuota } from '@shared/features/quota'
import { attention, alertCount, activity, openQuestions, overview, type Snapshot } from './attention'

function card(id: string, patch: Partial<Task> = {}): Task {
  return { id, title: 'Audit', description: '', createdAt: 1, updatedAt: 2, status: 'review', ...patch }
}

function result(id: string, workspaceId: string) {
  const routine: Routine = {
    id: 'schedule-' + id, workspaceId, cwd: workspaceId, name: 'Atlas', title: 'Audit', agent: 'codex',
    color: 'idle', prompt: '', schedule: { kind: 'daily', time: '10:00' }, enabled: true, allowEdits: false,
    createdAt: 1, nextRunAt: null
  }
  const run: RoutineRun = {
    id, routineId: routine.id, startedAt: 1, finishedAt: 20, trigger: 'schedule', status: 'succeeded',
    exitCode: 0, reviewed: false, taskAdded: false, summary: '', output: '', outputBytes: 0
  }
  return { routine, run }
}

function fixture(): Snapshot {
  const workspaces = ['a', 'b', 'c'].map((id): Workspace => ({
    id, name: id.toUpperCase(), path: id, layout: null, autoArrange: true, tasks: [],
    panes: Array.from({ length: 4 }, (_, i) => ({ id: id + i, agent: 'codex', accountId: id }))
  }))
  const [a, b] = workspaces
  a.tasks = [
    card('live', { status: 'in_progress', paneId: 'a0' }),
    card('send', { status: 'todo', delivery: { state: 'unknown', paneId: 'a1', attemptId: '1' } }),
    card('filed', { source: { kind: 'routine', routineId: 'schedule-1', runId: '1' } })
  ]
  b.tasks = [card('check', { verification: { status: 'failed', results: [], checkedAt: 12 } })]
  const task: SwarmTask = {
    id: 'build', swarmId: 'team', title: 'Build', spec: '', acceptance: [], files: [], checks: [],
    dependsOn: [], agent: 'codex', status: 'awaiting_lead', createdBy: 'Lead', createdAt: 1, updatedAt: 2, attempts: 1
  }
  const quota: AgentQuota = {
    agent: 'codex', account: { id: 'a', label: 'Studio' }, source: 'codex-log', stale: false,
    fiveHour: null, weekly: { usedPercent: 100, resetsAt: 100 }, observedAt: 10, rejected: true
  }
  return {
    workspaces, statuses: { a0: 'waiting' }, now: 50, quotas: [quota, quota],
    results: [result('1', 'a'), result('2', 'b')],
    swarm: {
      swarms: [{ id: 'team', mission: 'Ship', workspaceId: 'a', root: 'a', boardSlug: 'board',
        status: 'running', createdAt: 1, members: [{ name: 'Lead', agent: 'codex', paneId: 'a0', role: 'coordinator' }] }],
      tasks: [task], members: [{ name: 'Lead', swarmId: 'team', paneId: 'a0', activity: 'approval', pending: 0 }],
      messages: []
    }
  }
}

test('C3 expected table: 3 projects, 12 panes, 6 alerts, Lead work only in activity', () => {
  const s = fixture()
  const items = attention(s)
  assert.deepEqual(items.map(i => [i.group, i.project, i.kind, i.target, i.since]), [
    ['decide', 'A', 'input', { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a0' }, undefined],
    ['decide', 'A', 'delivery', { kind: 'task', workspaceId: 'a', taskId: 'send' }, undefined],
    ['decide', 'A', 'review', { kind: 'task', workspaceId: 'a', taskId: 'filed', review: true }, 20],
    ['decide', 'B', 'routine', { kind: 'routine', workspaceId: 'b', routineId: 'schedule-2', runId: '2' }, 20],
    ['problem', 'B', 'check', { kind: 'task', workspaceId: 'b', taskId: 'check', review: true }, 12],
    ['problem', 'A', 'quota', { kind: 'account', accountId: 'a', agent: 'codex' }, undefined]
  ])
  assert.equal(alertCount(items), 6)
  assert.match(activity(s).find(i => i.title === 'Build')!.reason, /Lead/)
  assert.equal(items[0].account, 'Studio')
  const ids = items.map(i => i.id).sort()
  assert.equal(new Set(ids).size, ids.length)
  s.workspaces.reverse().forEach(w => { w.tasks.reverse(); w.panes.reverse() })
  s.results.reverse()
  assert.deepEqual(attention(s).map(i => i.id).sort(), ids)
})

test('resolved, removed and completed causes do not leave alerts', () => {
  const s = fixture()
  s.statuses.a0 = 'idle'
  s.swarm.members = []
  s.workspaces[0].tasks = [card('done', { status: 'done', runError: 'old' })]
  s.workspaces.pop()
  s.workspaces.pop()
  s.results[0].run.reviewed = true
  s.now = 100
  assert.deepEqual(attention(s).map(i => i.group), ['done'])
  assert.equal(alertCount(attention(s)), 0)
})

test('failed send, missing pane, running checks and dependency waits', () => {
  const s = fixture()
  s.workspaces[0].tasks = [
    card('retry', { status: 'todo', delivery: { state: 'failed', attemptId: '1', paneId: 'a1' }, runError: 'Failed' }),
    card('lost', { status: 'in_progress', paneId: 'gone' }),
    card('checking', { verification: { status: 'running', results: [] } }),
    card('dep', { status: 'todo', dependsOn: ['retry'] })
  ]
  const rows = attention(s)
  assert.deepEqual(rows.find(i => i.kind === 'lost')?.target, { kind: 'task', workspaceId: 'a', taskId: 'lost', review: true })
  assert.equal(rows.filter(i => i.kind === 'retry').length, 1)
  assert.equal(rows.some(i => i.kind === 'review'), false)
  assert.ok(activity(s).some(i => i.reason.includes('dependency')))
  s.results[0].run.status = 'failed'
  assert.ok(attention(s).some(i => i.kind === 'routine' && i.group === 'problem'))
})

test('swarm issues require a live cause', () => {
  const s = fixture()
  const team = s.swarm.swarms[0]
  team.paused = true
  const msg = { id: 'q', from: 'Lead', to: 'user', text: 'Proceed?', swarmId: team.id, at: 7, delivered: true }
  s.swarm.messages = [{ ...msg, id: 'fyi', text: 'In progress' }, { ...msg, id: 'cc', to: 'all' }]
  assert.equal(attention(s).some(i => i.kind === 'question'), false)
  s.swarm.messages.push(msg)
  assert.deepEqual(attention(s).filter(i => i.kind === 'question').map(i => i.since), [7])
  assert.ok(attention(s).some(i => i.kind === 'budget'))
  team.status = 'stopped'
  team.interrupted = true
  assert.deepEqual(attention(s).filter(i => i.target?.kind === 'swarm').map(i => i.kind), ['interrupted'])
  team.interrupted = false
  assert.equal(attention(s).some(i => i.target?.kind === 'swarm'), false)
  team.status = 'running'
  team.paused = false
  s.swarm.messages = []
  s.swarm.tasks![0].status = 'failed'
  assert.deepEqual(attention(s).find(i => i.kind === 'swarm')?.target,
    { kind: 'swarm', workspaceId: 'a', swarmId: 'team', taskId: 'build' })
  s.swarm.tasks![0].status = 'done'
  assert.equal(attention(s).find(i => i.kind === 'swarm'), undefined)
  s.swarm.tasks![0].accepted = { by: 'Lead', at: 10, revision: 'abc', integratedRevision: 'abc', evidence: [], limitations: [] }
  assert.equal(attention(s).find(i => i.kind === 'swarm')?.group, 'done')
})
test('one result per run across projects, including reassignment and A3 filing errors', () => {
  const s = fixture()
  const [a, b] = s.workspaces
  b.tasks.push(a.tasks.pop()!)
  s.activeWorkspaceId = b.id
  s.unresolved = [
    { id: '1', routineId: 'schedule-1', title: 'Audit', workspaceId: 'a', reason: 'filing-failed', finishedAt: 20 },
    { id: 'orphan', routineId: 'deleted', title: 'Audit', workspaceId: 'gone', reason: 'missing-workspace', finishedAt: null }
  ]
  // The wait starts when the run ended. Without that time nothing is claimed.
  assert.deepEqual(['result:1', 'result:orphan'].map(id => attention(s).find(i => i.id === id)?.since), [20, undefined])
  const results = attention(s).filter(i => i.kind === 'routine' || i.kind === 'review')
  assert.equal(results.length, 3)
  // The card of run 1 is not saved yet, so its row says that instead of asking for a review.
  assert.deepEqual(results.filter(i => i.id === 'result:1' || i.kind === 'review').map(i => i.id), ['result:1'])
  assert.deepEqual(results.find(i => i.project === 'Removed project')?.target,
    { kind: 'routine', workspaceId: 'b', routineId: 'deleted', runId: 'orphan' })
  s.unresolved = []
  assert.equal(attention(s).filter(i => i.kind === 'routine').length, 1)
})

test('a successful retry clears a previous failure, independent of snapshot order', () => {
  const s = fixture()
  const last = s.results[1]
  s.results.push({ routine: last.routine, run: { ...last.run, id: 'failed', startedAt: 0, status: 'failed' } })
  for (let i = 0; i < 2; i++) {
    assert.equal(attention(s).filter(row => row.kind === 'routine').length, 1)
    s.results.reverse()
  }
})

test('quota events use recorded timestamps, retain account identity, expire and ignore stale samples', () => {
  const s = fixture()
  const q = s.quotas[0]
  s.quotas = [{ ...q, stale: true }]
  const limit = () => attention(s).find(i => i.kind === 'quota')
  assert.equal(limit(), undefined)
  s.quotas = [{ ...q, weekly: null, rejected: false, limitHitAt: 33 }]
  assert.equal(limit()?.since, 33)
  s.quotas[0].limitHitAt = null
  assert.equal(limit(), undefined)
  s.quotas[0].groupRejected = true
  assert.equal(limit()?.account, 'Studio')
})

test('removed or resolved targets are rejected before navigation, even with a matching title elsewhere', async () => {
  Object.assign(globalThis, { window: { api: { pty: { onData() {} } } } })
  const { useStore } = await import('../../store')
  const { visit } = await import('./sources')
  const s = fixture()
  const entries = [...attention(s), ...activity(s)]
  useStore.setState({ view: 'overview', workspaces: [s.workspaces[2]], activeWorkspaceId: 'c', accountsOpen: false })
  for (const entry of entries) assert.equal(visit(entry), false)
  const { view, activeWorkspaceId, accountsOpen } = useStore.getState()
  assert.deepEqual({ view, activeWorkspaceId, accountsOpen }, { view: 'overview', activeWorkspaceId: 'c', accountsOpen: false })
})

test('a question stays open until the user writes back or the sender is done', () => {
  let at = 0
  const say = (from: string, to: string, text: string, extra = {}) => ({ id: String(++at), swarmId: 's', from, to, text, at, delivered: true, ...extra })
  const open = (...messages: ReturnType<typeof say>[]): string[] => openQuestions(messages, 's').map((m) => m.text)
  const ask = say('Lead', 'user', 'QUESTION: keep the old format\nFiles: a.ts')
  assert.deepEqual(open(ask, say('Lead', 'user', 'Still working on the rest.')), [ask.text])
  assert.deepEqual(open(ask, say('Lead', 'user', 'Which one do you prefer?')), [ask.text, 'Which one do you prefer?'])
  assert.deepEqual(open(ask, say('Lead', 'user', 'BLOCKED: waiting for the build')), [ask.text, 'BLOCKED: waiting for the build'])
  assert.deepEqual(open(ask, say('Lead', 'user', ask.text)), [ask.text])
  assert.deepEqual(open(ask, say('Lead', 'user', 'BLOCKED: Waiting on Lead. No action needed.')), [ask.text])
  assert.deepEqual(open(ask, say('Lead', 'user', 'DONE: kept it\nAnything else?')), [])
  assert.deepEqual(open(ask, say('user', 'Lead', 'Yes')), [])
  assert.deepEqual(open(ask, say('user', 'Atlas, Lead', 'Yes')), [])
  assert.deepEqual(open(ask, say('user', 'all', 'Yes')), [])
  assert.deepEqual(open(ask, say('user', 'Atlas', 'Something else')), [ask.text])
  assert.deepEqual(open(ask, say('Lead', 'user', 'DONE: kept it')), [])
  // Copies, team messages, other swarms, links and questions quoted inside a report are not questions to the user.
  assert.deepEqual(open(say('Lead', 'user', 'Ready?', { quiet: true }), say('Lead', 'Atlas', 'Ready?'), say('Lead', 'user', 'Ready?', { swarmId: 'x' }),
    say('Lead', 'user', 'See https://example.com/?a=1 for details'), say('Lead', 'user', 'DONE: answered "why?" in the note')), [])
})

test('a question opens its message, and a reviewer is not listed twice', () => {
  const s = fixture()
  s.swarm.messages = [{ id: 'q', from: 'Lead', to: 'user', text: 'Proceed?', swarmId: 'team', at: 7, delivered: true }]
  assert.deepEqual(attention(s).find(i => i.kind === 'question')?.target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team', messageId: 'q' })
  s.statuses = { a0: 'working', a1: 'working' }
  s.swarm.members = []
  s.workspaces[0].tasks = []
  Object.assign(s.swarm.tasks![0], { status: 'reviewing', workerId: 'a0', reviewerId: 'a1' })
  // The worker's pane has moved on to something else; the reviewer's pane is the review itself.
  assert.deepEqual(activity(s).filter(i => i.kind === 'pane').map(i => i.id), ['pane:a:a0'])
})

test('a filed later success supersedes a failure, and an unsaved card is one item until it is saved', () => {
  const s = fixture()
  const [{ routine, run }] = s.results
  s.results = [{ routine, run: { ...run, taskAdded: true } }, { routine, run: { ...run, id: '0', startedAt: 0, status: 'failed' } }]
  s.filedRuns = ['1']
  assert.equal(attention(s).some(i => i.id === 'run:0'), false)
  s.unresolved = [{ id: '1', routineId: routine.id, title: 'Audit', workspaceId: 'a', reason: 'filing-failed' }]
  const about = () => attention(s).filter(i => i.id === 'result:1' || i.id === 'task:a:filed')
  assert.deepEqual(about().map(i => [i.id, i.group, i.target]), [
    ['result:1', 'problem', { kind: 'routine', workspaceId: 'a', routineId: routine.id, runId: '1' }]])
  s.workspaces[0].tasks.find(t => t.id === 'filed')!.status = 'done'
  assert.deepEqual(about().map(i => i.id), ['result:1'])
  s.unresolved = []
  assert.deepEqual(about().map(i => [i.id, i.group]), [['task:a:filed', 'done']])
})

test('a kept result is still shown when there is no project to open', () => {
  const s = fixture()
  Object.assign(s, { workspaces: [], results: [], quotas: [], activeWorkspaceId: undefined })
  s.unresolved = [{ id: 'orphan', routineId: 'gone', title: 'Audit', workspaceId: 'gone', reason: 'missing-workspace' }]
  assert.deepEqual(attention(s).map(i => [i.group, i.target, i.action]), [['problem', undefined, 'Add a project first']])
})

test('restart problems retain exact task targets and failed runs marked read still need action', () => {
  const s = fixture()
  const task = s.swarm.tasks![0]
  Object.assign(s.swarm.swarms[0], { status: 'stopped', interrupted: true })
  s.swarm.tasks!.push({ ...task, id: 'broken', status: 'failed', note: 'Interrupted' },
    { ...task, id: 'blocked', status: 'queued', dependsOn: ['lost'] })
  Object.assign(s.results[1].run, { status: 'failed', reviewed: true, summary: 'Sign in again' })
  const list = attention(s)
  assert.deepEqual(list.filter(x => x.kind === 'swarm').map(x => x.target),
    ['broken', 'blocked'].map(taskId => ({ kind: 'swarm', workspaceId: 'a', swarmId: 'team', taskId })))
  assert.deepEqual(list.filter(x => x.kind === 'routine').map(x => x.target),
    [{ kind: 'routine', workspaceId: 'b', routineId: 'schedule-2', runId: '2' }])
  assert.match(list.find(x => x.kind === 'routine')!.reason, /Sign in/)
  assert.ok(activity(s).some(x => x.id === 'swarm:team:build'))
})

test('a recovered assignment with a missing workspace pane has one actionable task target', () => {
  const s = fixture()
  const team = s.swarm.swarms[0]
  Object.assign(team, { interrupted: true, status: 'stopped' })
  team.members.push({ name: 'Atlas', role: 'builder', paneId: 'gone', agent: 'codex' })
  Object.assign(s.swarm.tasks![0], { status: 'queued', assignee: 'Atlas', assigneeId: 'gone' })
  const problems = attention(s).filter(i => i.kind === 'swarm')
  assert.deepEqual(problems.map(i => i.target), [{ kind: 'swarm', workspaceId: 'a', swarmId: 'team', taskId: 'build' }])
})

test('a live pane still detached after a partial resume blocks its queued assignment until attached', () => {
  const s = fixture()
  const team = s.swarm.swarms[0]
  team.recovered = true
  team.members.push({ name: 'Atlas', role: 'builder', paneId: 'a1', agent: 'codex' })
  s.workspaces[0].panes[1].swarmId = team.id
  s.statuses.a1 = 'idle'
  Object.assign(s.swarm.tasks![0], { status: 'queued', assignee: 'Atlas', assigneeId: 'a1' })
  const member = { swarmId: team.id, name: 'Atlas', paneId: 'a1', activity: 'left' as const, pending: 0 }
  s.swarm.members.push(member)
  const problems = () => attention(s).filter(i => i.kind === 'swarm')
  assert.deepEqual(problems().map(i => i.target), [{ kind: 'swarm', workspaceId: 'a', swarmId: 'team', taskId: 'build' }])
  Object.assign(member, { activity: 'idle' })
  assert.deepEqual(problems(), [])
})

test('routine failures follow recorded order through backwards and identical clock readings', () => {
  const s = fixture()
  const { routine, run } = s.results[1]
  const errors = () => attention(s).filter(i => i.kind === 'routine').map(i => i.id)
  s.results = [{ routine, run: { ...run, order: 0, startedAt: 10, status: 'failed' } }]
  s.results.push({ routine, run: { ...run, id: 'later', order: 1, startedAt: 5, status: 'failed' } })
  assert.deepEqual(errors(), ['run:later'])
  s.results.push({ routine, run: { ...run, id: 'fixed', order: 2, startedAt: 5, reviewed: true } })
  assert.deepEqual(errors(), [])
  s.results.reverse()
  assert.deepEqual(errors(), [])
})

test('one alert per pane combines draft, approval and multiple checks without duplicating a task', () => {
  const s = fixture()
  const member = s.swarm.members[0]
  member.hold = { kind: 'draft', text: 'Finish typing first.', at: 5 }
  const task = s.swarm.tasks![0]
  task.status = 'running'
  task.workerId = 'a0'
  const message = { id: 'm', from: 'user', to: 'all', text: 'Check', swarmId: 'team', at: 7, delivered: true }
  s.swarm.messages = [1, 2].map(n => ({ ...message, id: 'm' + n, deliveries: {
    a0: { state: 'unknown', at: 10 + n, reason: 'Enter unconfirmed.' }, a1: { state: 'answered', at: 10 }
  } }))
  const pane = () => attention(s).filter(i => i.target?.kind === 'pane')
  assert.equal(pane().length, 1)
  assert.deepEqual(pane()[0].target, { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a0' })
  assert.match(pane()[0].reason, /2 deliveries to check.*Draft in terminal.*Approval/)
  assert.ok(!activity(s).some(i => i.title === task.title))
  member.activity = 'idle'
  s.statuses.a0 = 'idle'
  s.swarm.messages.forEach(m => { m.deliveries!.a0.state = 'ended' })
  assert.equal(pane().length, 1)
  assert.match(pane()[0].reason, /Draft/)
  member.hold = undefined
  s.swarm.messages.push({ ...message, id: 'other', swarmId: 'other', deliveries: { a0: { state: 'unsent', at: 8 } } })
  assert.equal(pane().length, 0)
  assert.ok(activity(s).some(i => i.title === task.title))
})

function deliveryFixture(): Snapshot {
  const s = fixture()
  s.workspaces = [s.workspaces[0]]
  s.workspaces[0].tasks = []
  s.results = []
  s.quotas = []
  s.statuses = {}
  Object.assign(s.swarm.tasks![0], { status: 'running', workerId: 'a1' })
  s.swarm.members[0].activity = 'idle'
  s.swarm.swarms[0].members.push({ name: 'Nova', role: 'builder', paneId: 'a1', agent: 'codex' })
  s.swarm.members.push({ name: 'Nova', swarmId: 'team', paneId: 'a1', activity: 'idle', pending: 0 })
  s.swarm.messages = [{ id: 'm', swarmId: 'team', from: 'user', to: 'all', text: 'Review', at: 1, delivered: false,
    deliveries: { a1: { state: 'unknown', at: 5, reason: 'Enter unconfirmed.' } } }]
  return s
}

test('interrupted deliveries open recovery once per recipient, even without a workspace pane', () => {
  const s = deliveryFixture()
  const team = s.swarm.swarms[0]
  team.status = 'stopped'
  team.interrupted = true
  s.swarm.members = []
  s.workspaces[0].panes = [s.workspaces[0].panes[0]]
  s.swarm.messages.push({ ...s.swarm.messages[0], id: 'second', deliveries: {
    a0: { state: 'interrupted', at: 8, reason: 'Closed before reply.' },
    a1: { state: 'unknown', at: 9, reason: 'Enter unconfirmed.' }
  } })
  const items = attention(s)
  assert.equal(items.filter(i => i.reason === 'Swarm interrupted').length, 1)
  assert.deepEqual(activity(s), [])
  const checks = items.filter(i => i.kind === 'delivery')
  assert.equal(checks.length, 2)
  assert.equal(new Set(items.map(i => i.id)).size, 3)
  for (const i of checks) assert.deepEqual(i.target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team', recovery: true })
  assert.match(checks.find(i => i.title.includes('Nova'))!.reason, /2 deliveries to check.*Enter unconfirmed/)
  assert.match(checks.find(i => i.title.includes('Lead'))!.reason, /Closed before reply/)
  s.swarm.messages.pop()
  assert.equal(attention(s).length, 2)
  team.interrupted = false
  assert.deepEqual(attention(s), [])
})

for (const checks of [undefined, 1]) test(`exited worker with an unknown delivery appears only once (member.checks=${checks})`, () => {
  const s = deliveryFixture()
  s.statuses.a1 = 'exited'
  Object.assign(s.swarm.members[1], { activity: 'left', checks })
  const { items, ongoing } = overview(s)
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].target, { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a1' })
  assert.match(items[0].reason, /Enter unconfirmed/)
  assert.deepEqual(ongoing, [])
})

for (const state of ['running', 'interrupted', 'recovered']) {
  for (const pane of ['open', 'exited', 'closed']) {
    for (const running of [false, true]) for (const checks of [undefined, 1]) {
      test(`one delivery alert: ${state}, pane ${pane}, running task=${running}, member.checks=${checks}`, () => {
        const s = deliveryFixture()
        const team = s.swarm.swarms[0]
        team.interrupted = state === 'interrupted'
        team.status = team.interrupted ? 'stopped' : 'running'
        team.recovered = state === 'recovered'
        if (!running) s.swarm.tasks = []
        if (pane === 'closed') s.workspaces[0].panes = s.workspaces[0].panes.filter(p => p.id !== 'a1')
        if (pane === 'exited') s.statuses.a1 = 'exited'
        if (pane !== 'open') s.swarm.members[1].activity = 'left'
        s.swarm.members[1].checks = checks

        const { items, ongoing } = overview(s)
        assert.equal(items.length, team.interrupted ? 2 : 1)
        assert.deepEqual(ongoing, [])
        const deliveries = items.filter(i => i.kind === 'delivery')
        assert.equal(deliveries.length, 1)
        const [alert] = deliveries
        assert.match(alert.title, /Nova/)
        assert.match(alert.reason, /Check delivery.*Enter unconfirmed/)
        const room = { kind: 'swarm', workspaceId: 'a', swarmId: 'team' }
        if (team.interrupted || (team.recovered && pane === 'closed')) {
          assert.deepEqual(alert.target, { ...room, recovery: true })
        } else if (pane === 'closed') {
          assert.deepEqual(alert.target, { ...room, messageId: 'm' })
          assert.equal(alert.action, 'Open message')
        } else {
          assert.deepEqual(alert.target, { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a1' })
        }

        team.status = 'stopped'
        team.interrupted = false
        assert.deepEqual(overview(s), { items: [], ongoing: [] })
      })
    }
  }
}

test('a member out of quota is listed once: by its account when the meter knows, else by its terminal', () => {
  const s = deliveryFixture()
  s.swarm.messages = []
  s.swarm.members[1].hold = { kind: 'limit', text: 'Usage limit reached. Opens at 14:00.', at: 7 }
  const { items, ongoing } = overview(s)
  assert.deepEqual(items.map(i => [i.kind, i.group, i.reason, i.since]), [['quota', 'problem', 'Usage limit reached. Opens at 14:00.', 7]])
  assert.deepEqual(items[0].target, { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a1' })
  // Its task waits with it: listed as going on, not as running and not as a second problem.
  assert.deepEqual(ongoing.map(i => [i.id, i.reason, i.running]), [['swarm:team:build', 'Usage limit reached', false]])

  s.quotas = [{ agent: 'codex', account: { id: 'a', label: 'Work' }, limitHitAt: 6, stale: false, source: 'live' } as unknown as Snapshot['quotas'][number]]
  assert.deepEqual(attention(s).map(i => i.id), ['quota:codex:a'])
  s.quotas = []
  s.swarm.members[1].hold = undefined
  assert.deepEqual(attention(s), [])
})

for (const role of ['builder', 'coordinator'] as const) test(`partial recovery flags a disconnected ${role} only once`, () => {
  const s = deliveryFixture()
  const team = s.swarm.swarms[0]
  team.recovered = true
  const member = team.members.find(m => m.role === role)!
  s.workspaces[0].panes = s.workspaces[0].panes.filter(p => p.id !== member.paneId)
  s.swarm.members.find(m => m.paneId === member.paneId)!.activity = 'left'
  if (role === 'builder') {
    s.swarm.messages[0].deliveries!.a1.state = 'queued'
  } else {
    s.swarm.messages = []
    s.swarm.tasks![0].status = 'awaiting_lead'
  }
  const { items, ongoing } = overview(s)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, member.name + ' is not connected')
  assert.deepEqual(items[0].target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team', recovery: true })
  assert.deepEqual(ongoing, [])
})

test('a save failure shared by several panes raises one problem until the last hold clears', () => {
  const s = deliveryFixture()
  s.swarm.messages = []
  s.swarm.tasks = []
  const text = 'Cannot save swarm state. Sending paused.'
  for (const m of s.swarm.members) m.hold = { kind: 'save', text, at: 7 }
  const items = attention(s)
  assert.equal(items.length, 1)
  assert.equal(items[0].group, 'problem')
  assert.equal(items[0].reason, text)
  assert.deepEqual(items[0].target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team' })
  const other = { ...s.swarm.swarms[0], id: 'other', members: [{ ...s.swarm.swarms[0].members[0], paneId: 'a2' }] }
  s.swarm.swarms.push(other)
  s.swarm.members.push({ ...s.swarm.members[0], paneId: 'a2', swarmId: other.id })
  assert.equal(attention(s).length, 2)
  other.status = 'stopped'
  s.swarm.members[0].hold = undefined
  assert.equal(attention(s).length, 1)
  s.swarm.members[1].hold = undefined
  assert.deepEqual(attention(s), [])
})

test('partial recovery ignores queued cc messages but still flags the disconnected Lead', () => {
  const s = deliveryFixture()
  s.swarm.swarms[0].recovered = true
  s.swarm.tasks = []
  for (const member of s.swarm.members) member.activity = 'left'
  const cc = { ...s.swarm.messages[0], quiet: true, deliveries: {
    a0: { state: 'queued' as const, at: 7 }, a1: { state: 'queued' as const, at: 7 }
  } }
  s.swarm.messages = [cc, { ...cc, id: 'old', deliveries: undefined, pendingPaneIds: ['a0', 'a1'] }]
  assert.deepEqual(attention(s).map(i => [i.agent, i.reason]), [
    ['Lead', 'The Lead terminal has not been connected since the restart']
  ])
  s.swarm.messages.push({ ...cc, id: 'request', quiet: false })
  assert.deepEqual(attention(s).map(i => i.reason), ['1 message waits for this terminal', '1 message waits for this terminal'])
})

test('partial recovery uses each pane’s queue and checks, falling back to old pending IDs', () => {
  const s = fixture()
  const team = s.swarm.swarms[0]
  team.recovered = true
  team.members.push({ name: 'Scout', role: 'builder', paneId: 'lost', agent: 'codex' })
  const m = { id: 'm', from: 'user', to: 'all', text: 'Check', swarmId: team.id, at: 7, delivered: false, pendingPaneIds: ['lost'] }
  s.swarm.messages = [m]
  const missing = () => attention(s).find(i => i.id === 'session:team:lost')
  assert.match(missing()!.reason, /message waits/)
  s.swarm.messages = [{ ...m, deliveries: { lost: { state: 'answered', at: 7 } } }]
  assert.equal(missing(), undefined)
  s.swarm.messages = [{ ...m, delivered: true, pendingPaneIds: [], deliveries: { lost: { state: 'unsent', at: 7 } } }]
  assert.match(missing()!.reason, /Check delivery/)
  s.swarm.messages[0].deliveries!.lost.state = 'queued'
  assert.match(missing()!.reason, /message waits/)
})

test('mission takes priority over legacy holds, approval and Lead tasks, then moves out of Needs you', () => {
  const s = fixture()
  const lead = s.swarm.members[0]
  lead.hold = { kind: 'save', at: 8, text: 'Old save error' }
  lead.warning = { at: 8, text: 'Old warning' }
  lead.mission = { stage: 'pasted', at: 9, text: 'Enter was not confirmed.' }
  const mission = () => attention(s).filter(i => i.id === 'mission:team' || i.id === 'pane:a:a0' || i.id === 'save:team')
  assert.equal(mission().length, 1)
  assert.equal(mission()[0].reason, 'Mission pasted · Enter unconfirmed. Enter was not confirmed.')
  assert.deepEqual(mission()[0].target, { kind: 'pane', workspaceId: 'a', swarmId: 'team', paneId: 'a0' })
  lead.mission = { stage: 'sent', at: 10, text: 'No reply yet.' }
  assert.equal(mission().length, 0)
  assert.equal(overview(s).ongoing.filter(e => e.id === 'mission:team').length, 1)
  delete lead.mission
  assert.ok(!overview(s).ongoing.some(e => e.id === 'mission:team'))
})

for (const stage of ['pasted', 'sent'] as const) {
  test(`one Lead prompt, one mission row when ${stage}, without swallowing older or other recipients’ checks`, () => {
    const s = deliveryFixture()
    const lead = s.swarm.members[0]
    const mission = { stage, at: 5, text: 'Mission status.', messageIds: ['m', 'second'] }
    lead.mission = mission
    lead.checks = 2
    const [first] = s.swarm.messages
    first.deliveries = { a0: { state: 'unknown', at: 5 } }
    s.swarm.messages.push({ ...first, id: 'second' })
    const checks = () => attention(s).filter(i => i.kind === 'delivery')
    assert.deepEqual(checks(), [])
    assert.equal(attention(s).filter(i => i.kind === 'mission').length, stage === 'pasted' ? 1 : 0)
    assert.equal(overview(s).ongoing.filter(i => i.kind === 'mission').length, stage === 'sent' ? 1 : 0)
    s.swarm.messages.push({ ...first, id: 'old', deliveries: { a0: { state: 'unknown', at: 7 } } })
    lead.checks++
    assert.equal(checks().length, 1)
    assert.equal(checks()[0].reason, 'Check delivery')
    assert.equal(checks()[0].since, 7)
    assert.deepEqual(checks()[0].target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team', messageId: 'old' })
    s.swarm.messages.push({ ...first, id: 'older', deliveries: { a0: { state: 'unknown', at: 2 } } })
    assert.equal(checks()[0].reason, '2 deliveries to check')
    first.deliveries = { ...first.deliveries, a1: { state: 'unknown', at: 5 } }
    assert.equal(checks().length, 2)
    assert.ok(checks().some(i => i.id === 'pane:a:a1'))
  })
}

test('an unsaved stop wins over interrupted and over stale member events', () => {
  const s = fixture()
  const team = s.swarm.swarms[0]
  team.status = 'stopped'
  team.interrupted = true
  team.unsaved = { at: 7, text: 'Disk full' }
  s.swarm.members[0].mission = { stage: 'not_pasted', at: 5, text: 'Draft' }
  const rows = attention(s).filter(e => e.target?.kind === 'swarm' && e.target.swarmId === team.id)
  assert.deepEqual(rows.map(r => r.kind), ['save'])
  assert.match(rows[0].reason, /Disk full/)
  assert.equal(rows[0].action, 'Open swarm')
})

test('a Lead pane reassigned to another swarm must not receive the mission navigation action', () => {
  const s = fixture()
  s.swarm.members[0].mission = { stage: 'not_pasted', at: 9, text: 'Waiting for the terminal.' }
  s.workspaces[0].panes[0].swarmId = 'other'
  const item = overview(s).ongoing.find(i => i.id === 'mission:team')
  assert.match(item!.title, /Terminal unavailable/)
  assert.deepEqual(item?.target, { kind: 'swarm', workspaceId: 'a', swarmId: 'team' })
})

test('opening the CLI needs no attention until a hold, warning or uncertain Enter arrives', () => {
  const s = fixture()
  const lead = s.swarm.members[0]
  lead.mission = { stage: 'not_pasted', at: 2, text: 'The CLI is starting.' }
  const rows = () => [attention(s), overview(s).ongoing].map(list => list.filter(e => e.id === 'mission:team').length)
  assert.deepEqual(rows(), [0, 1])
  lead.hold = { kind: 'draft', text: 'Draft', at: 3 }
  assert.deepEqual(rows(), [1, 0])
  delete lead.hold
  lead.warning = { at: 4, text: 'Check input.' }
  assert.deepEqual(rows(), [1, 0])
  delete lead.warning
  lead.mission = { stage: 'pasted', at: 5, text: 'The CLI exited. It goes along with your next message to Lead.' }
  assert.deepEqual(rows(), [1, 0])
  assert.equal(attention(s).find(e => e.id === 'mission:team')?.reason, 'Mission pasted · Enter unconfirmed. ' + lead.mission.text)
})
