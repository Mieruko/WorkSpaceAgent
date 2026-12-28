import { type CodexAccountQuota, DEFAULT_QUOTA_SETTINGS, type QuotaAgent } from '@shared/features/quota'
import { MAX_PANES, type Task, type Workspace } from '@shared/types'
import { useStore } from '../../store'
import { applyTaskPaneStatus, resolveUnknownDelivery, verifyTask } from '../tasks/execution'
import { useQuota, effective, refresh } from './store'
import { cancelQueue, planFor, pump, readyTasks, runPlan, sendTaskToPane, setAutoDispatch, useDispatch } from './dispatch'
import assert from 'node:assert/strict'
import { test } from 'node:test'

function eq(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`)
}
const sent: string[] = []
Object.assign(globalThis, { window: { api: { pty: { sendPrompt: () => assert.fail('Unexpected unconfirmed send') } } } })
const task = (id: string): Task => ({ id, title: id, description: '', status: 'todo', createdAt: 0, updatedAt: 0 })
const workspace = (id = 'w'): Workspace => ({ id, name: id, path: '.', panes: [], tasks: [], layout: null, autoArrange: true })
function reset(agents: QuotaAgent[] = ['claude', 'codex'], n = 3): Workspace {
  sent.length = 0
  Object.assign(window.api, { store: { checkpoint: async () => {} } })
  Object.assign(window.api.pty, { submitTask: async (id: string, _text: string, attemptId: string) => {
    sent.push(id)
    return { attemptId, submitted: true }
  } })
  const w = workspace()
  w.panes = agents.map((agent, i) => ({ id: `p${i}`, agent }))
  w.tasks = Array.from({ length: n }, (_, i) => task(`t${i}`))
  useStore.setState({ workspaces: [w], activeWorkspaceId: w.id, loaded: true, view: 'quota', statuses: Object.fromEntries(w.panes.map((p) => [p.id, 'idle'])) })
  useDispatch.setState({ queue: [], launching: {}, dispatched: {}, accountUnits: {}, preparing: {}, targets: {} })
  useQuota.setState({ resetWaits: [], readError: undefined, checkedAt: null, settingsLoaded: true, availability: { claude: true, codex: true, antigravity: false, cursor: false, 'gemini-cli': false, copilot: false, aider: false, shell: true }, readings: null, codexLimitHits: {}, limitHits: {}, settings: { ...DEFAULT_QUOTA_SETTINGS, manual: { claude: 90, codex: 28, antigravity: null }, maxParallel: 1 } })
  return w
}
const current = (): Workspace => useStore.getState().workspaces[0]

test('isolated dependents surface the shared prerequisite commit requirement without launching', async () => {
  const w = reset(['codex'], 2)
  w.tasks[0].status = 'done'
  w.tasks[0].title = 'Shared prerequisite'
  w.tasks[1].isolated = true
  w.tasks[1].dependsOn = ['t0']
  const message = 'Commit the changes from Shared prerequisite before starting this task'
  const preparations: unknown[][] = []
  Object.assign(window.api, { tasks: { prepare: async (...args: unknown[]) => { preparations.push(args); throw new Error(message) } } })
  sendTaskToPane(w.id, 't1', 'p0')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(preparations, [['.', 't1', undefined, 'Shared prerequisite']])
  assert.equal(current().tasks[1].runError, message)
  assert.equal(current().tasks[1].status, 'todo')
  assert.equal(current().tasks[1].worktree, undefined)
  assert.equal(current().panes.length, 1)
  assert.deepEqual(sent, [])
  assert.deepEqual(useDispatch.getState().preparing, {})
  assert.deepEqual(useDispatch.getState().launching, {})
})

test('Run plan and auto-dispatch reserve idle swarm members, including isolated tasks', () => {
  for (const isolated of [false, true]) for (const automatic of [false, true]) {
    const w = reset(['codex'], 1)
    w.panes[0].swarmId = 'team'
    w.tasks[0].isolated = isolated
    let prepared = false
    Object.assign(window.api, { tasks: { prepare: async () => { prepared = true; throw new Error('Unexpected preparation') } } })
    useQuota.setState((s) => ({ readError: 'offline', settings: { ...s.settings, overrides: { t0: 'codex' }, autoDispatch: { w: automatic } } }))
    if (automatic) pump()
    else runPlan(w)
    assert.deepEqual(sent, [])
    assert.equal(prepared, false)
    assert.deepEqual(current().panes, w.panes)
    assert.equal(current().tasks[0].status, 'todo')
    if (!automatic) assert.equal(useDispatch.getState().queue.length, 1)
  }
})

test('swarm members count toward the parallel cap while a separate pane can take board work', async () => {
  const w = reset(['codex', 'codex'], 1)
  w.panes[0].swarmId = 'team'
  useQuota.setState((s) => ({ settings: { ...s.settings, overrides: { t0: 'codex' } } }))
  runPlan(w)
  assert.deepEqual(sent, [])
  useQuota.setState((s) => ({ settings: { ...s.settings, maxParallel: 2 } }))
  pump()
  await flush()
  assert.deepEqual(sent, ['p1'])
  assert.equal(current().panes[0].id, 'p0')
})

test('manual board sends cannot reuse or restart a swarm pane', () => {
  for (const isolated of [false, true]) {
    const w = reset(['codex'], 1)
    w.panes[0].swarmId = 'team'
    w.panes[0].cwd = '/other-checkout'
    w.tasks[0].isolated = isolated
    assert.throws(() => sendTaskToPane('w', 't0', 'p0'), /swarm/i)
    assert.deepEqual(sent, [])
    assert.equal(current().panes[0].id, 'p0')
    assert.equal(current().tasks[0].status, 'todo')
    assert.deepEqual(useDispatch.getState().preparing, {})
  }
})

test('exited swarm panes release parallel capacity without being reused', async () => {
  const w = reset(['codex', 'codex'], 1)
  w.panes[0].swarmId = 'team'
  useStore.getState().setStatus('p0', 'exited')
  useQuota.setState((s) => ({ settings: { ...s.settings, overrides: { t0: 'codex' } } }))
  runPlan(w)
  await flush()
  assert.deepEqual(sent, ['p1'])
  assert.equal(current().panes[0].id, 'p0')
})

test('a pending launch cannot deliver board work after its pane joins a swarm', () => {
  const w = reset(['codex'], 1)
  w.panes[0].swarmId = 'team'
  useDispatch.setState({ launching: { p0: { workspaceId: 'w', taskId: 't0', agent: 'codex', at: Date.now(), manual: true } } })
  pump()
  assert.deepEqual(sent, [])
  assert.deepEqual(useDispatch.getState().launching, {})
  assert.equal(current().tasks[0].status, 'todo')
})

test('isolation preparation rechecks swarm ownership before restarting the pane', async () => {
  const w = reset(['codex'], 1)
  w.tasks[0].isolated = true
  let finish!: (value: unknown) => void
  Object.assign(window.api, { tasks: { prepare: () => new Promise((resolve) => { finish = resolve }) } })
  sendTaskToPane('w', 't0', 'p0')
  useStore.setState((s) => ({ workspaces: s.workspaces.map((workspace) => ({ ...workspace, panes: workspace.panes.map((p) => ({ ...p, swarmId: 'team' })) })) }))
  finish({ path: '/checkout', branch: 'wsa/task-t0', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(sent, [])
  assert.equal(current().panes[0].id, 'p0')
  assert.equal(current().panes[0].cwd, undefined)
  assert.match(current().tasks[0].runError!, /swarm/i)
  assert.deepEqual(useDispatch.getState().preparing, {})
})

test('parallel cap queues remaining work', async () => {
  const w = reset()
  runPlan(w)
  await flush()
  eq(sent, ['p1'], 'only one Codex pane at parallel limit')
  eq(useDispatch.getState().queue.length, 2, 'remaining work queued')
  const running = current().tasks.find((t) => t.status === 'in_progress')!
  useStore.getState().moveTask(w.id, running.id, 'review')
  pump()
  await flush()
  eq(sent.length, 2, 'idle pane receives next task')
  eq(useStore.getState().view, 'quota', 'view retained')
})

test('new pane waits for idle', async () => {
  const w = reset([], 2)
  runPlan(w)
  eq(sent.length, 0, 'no send before startup')
  eq(current().panes.length, 1, 'launch respects max parallel')
  eq(useStore.getState().view, 'quota', 'launch restores view')
  const pane = current().panes[0]
  useStore.getState().setStatus(pane.id, 'waiting')
  pump()
  eq(sent.length, 0, 'startup question not answered by task')
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  eq(sent, [pane.id], 'send after idle')
  eq(current().tasks.filter((t) => t.status === 'in_progress').length, 1, 'task associated and moved')
})

test('exhausted agents retain queued work', async () => {
  const w = reset([], 2)
  runPlan(w)
  useQuota.setState((s) => ({ settings: { ...s.settings, manual: { claude: 100, codex: 100, antigravity: null } } }))
  for (const p of current().panes) useStore.getState().setStatus(p.id, 'idle')
  pump()
  eq(sent.length, 0, 'quota exhausted during startup blocks send')
  eq(useDispatch.getState().queue.length, 2, 'all exhausted retains queue')
  cancelQueue(w.id)
  eq(useDispatch.getState().queue.length, 0, 'cancel clears queue')
})

test('override cannot bypass exclusion', async () => {
  const w = reset()
  useQuota.setState((s) => ({ settings: { ...s.settings, included: { claude: false, codex: false, antigravity: false }, overrides: { t0: 'claude' } } }))
  eq(runPlan(w), 0, 'override cannot bypass exclusion')
  eq(sent.length, 0, 'excluded agent receives nothing')
})

test('parallel cap applies to existing panes', async () => {
  const w = reset(['codex', 'codex', 'codex'])
  runPlan(w)
  await flush()
  eq(sent.length, 1, 'existing idle panes still obey parallel cap')
})

test('cancel during startup', async () => {
  const w = reset([], 1)
  runPlan(w)
  cancelQueue(w.id)
  for (const p of current().panes) useStore.getState().setStatus(p.id, 'idle')
  pump()
  eq(sent.length, 0, 'cancel also cancels startup delivery')
})

test('workspace scoped auto dispatch counts', async () => {
  const w = reset(['claude', 'codex'], 1)
  const second = { ...workspace('second'), panes: [{ id: 'p2', agent: 'codex' as const }], tasks: [task('second-task')] }
  useStore.setState((s) => ({ workspaces: [w, second], statuses: { ...s.statuses, p2: 'idle' } }))
  useQuota.setState((s) => ({ readError: 'offline', settings: { ...s.settings, autoDispatch: { w: true, second: true }, overrides: { t0: 'claude' } } }))
  pump()
  await flush()
  eq(sent, ['p0', 'p2'], 'auto-dispatch honors overrides and workspace fairness')
  eq(useDispatch.getState().dispatched, { w: { claude: 1 }, second: { codex: 1 } }, 'counts scoped to workspace')
})

test('expired windows and manual rejection', async () => {
  reset()
  const now = Date.now()
  const reading = { agent: 'claude' as const, fiveHour: { usedPercent: 100, resetsAt: now - 1 }, weekly: { usedPercent: 20, resetsAt: now + 9999 }, rejected: true, stale: true, source: 'claude-usage' as const, observedAt: now - 1000 }
  useQuota.setState((s) => ({ readings: { claude: reading, codex: { ...reading, agent: 'codex' } }, settings: { ...s.settings, manual: { claude: null, codex: null, antigravity: null } } }))
  eq(effective(useQuota.getState(), 'claude', now).rejected, false, 'expired full window releases rejection')
  useQuota.setState((s) => ({ readings: { ...s.readings!, claude: { ...reading, fiveHour: { usedPercent: 100, resetsAt: now + 9999 } } }, settings: { ...s.settings, manual: { claude: 0, codex: null, antigravity: null } } }))
  eq(effective(useQuota.getState(), 'claude', now).rejected, true, 'manual estimate cannot bypass provider rejection')
})

test('blocked tasks never enter a plan; completion releases their dependency', async () => {
  const w = reset(['codex'], 2)
  w.tasks[1].dependsOn = [w.tasks[0].id]
  assert.equal(runPlan(w), 1)
  await flush()
  assert.equal(sent.length, 1)
  useStore.getState().moveTask(w.id, 't0', 'done')
  assert.equal(runPlan(current()), 1)
  await flush()
  assert.equal(sent.length, 2)
})

test('isolated dispatch reserves the pane and sends only after the new checkout is ready', async () => {
  const w = reset(['codex'], 2)
  w.tasks[0].isolated = true
  let finish!: (value: unknown) => void
  Object.assign(window.api, { tasks: { prepare: () => new Promise((resolve) => { finish = resolve }) } })
  runPlan(w)
  assert.equal(sent.length, 0)
  assert.equal(Object.keys(useDispatch.getState().preparing).length, 1)
  assert.equal(useDispatch.getState().queue.length, 1)
  pump()
  assert.equal(sent.length, 0)
  const worktree = { path: '/checkout', branch: 'wsa/task-t0', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' }
  finish(worktree)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const pane = current().panes[0]
  assert.equal(pane.cwd, '/checkout')
  assert.equal(pane.taskId, 't0')
  assert.notEqual(pane.id, 'p0')
  assert.equal(sent.length, 0)
  useStore.getState().setStatus(pane.id, 'waiting')
  pump()
  assert.equal(sent.length, 0)
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [pane.id])
  assert.equal(current().tasks[0].status, 'in_progress')
})

test('cancelled preparation does not launch or deliver a task', async () => {
  const w = reset(['codex'], 1)
  w.tasks[0].isolated = true
  let finish!: (value: unknown) => void
  Object.assign(window.api, { tasks: { prepare: () => new Promise((resolve) => { finish = resolve }) } })
  runPlan(w)
  cancelQueue(w.id)
  finish({ path: '/checkout', branch: 'wsa/task-t0', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(current().panes[0].id, 'p0')
  assert.equal(sent.length, 0)
  assert.equal(Object.keys(useDispatch.getState().preparing).length, 0)
  assert.equal(current().tasks[0].worktree?.path, '/checkout')
})

test('blocked and errored launches release their pane and task reservations', async () => {
  for (const blocked of [true, false]) {
    reset(['codex'], 2)
    const t = current().tasks[0]
    if (blocked) t.dependsOn = ['t1']
    else t.runError = 'Preparation failed'
    useDispatch.setState({ launching: { p0: { workspaceId: 'w', taskId: 't0', agent: 'codex', at: Date.now(), manual: true } } })
    pump()
    assert.deepEqual(useDispatch.getState().launching, {})
    assert.equal(sent.length, 0)
    // A different task can reuse the released idle pane.
    sendTaskToPane('w', 't1', 'p0')
    await flush()
    assert.deepEqual(sent, ['p0'])
  }
})

test('preparation failures attach an actionable error to the card and leave no reservation', async () => {
  const w = reset(['codex'], 1)
  w.tasks[0].isolated = true
  Object.assign(window.api, { tasks: { prepare: async () => { throw new Error('No committed branch') } } })
  runPlan(w)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.match(current().tasks[0].runError!, /No committed branch.*disable separate worktree isolation/)
  assert.equal(Object.keys(useDispatch.getState().preparing).length, 0)
  assert.equal(current().tasks[0].status, 'todo')
})

test('failed isolated launches record an error and auto-dispatch waits for an explicit retry', async () => {
  const w = reset([], 1)
  w.tasks[0].isolated = true
  useQuota.setState((s) => ({ readError: 'offline', settings: { ...s.settings, autoDispatch: { w: true }, overrides: { t0: 'codex' } } }))
  const worktree = { path: '/checkout', branch: 'wsa/task-t0', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' }
  let preparations = 0
  let retry = false
  Object.assign(window.api, { tasks: { prepare: async () => {
    preparations++
    if (preparations > 1 && !retry) throw new Error('Unexpected automatic retry')
    return worktree
  } } })
  const launchAgents = useStore.getState().launchAgents
  useStore.setState({ launchAgents: () => 0 })
  try {
    pump()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(current().tasks[0].status, 'todo')
    assert.match(current().tasks[0].runError!, /Could not start an agent pane.*Retry/)
    assert.deepEqual(current().tasks[0].worktree, worktree)
    assert.deepEqual(useDispatch.getState().preparing, {})
    assert.deepEqual(useDispatch.getState().launching, {})
    for (let i = 0; i < 3; i++) pump()
    assert.equal(preparations, 1)
    assert.deepEqual(sent, [])
    useStore.setState({ launchAgents })
    retry = true
    useStore.getState().updateTask('w', 't0', { runError: undefined })
    pump()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(preparations, 2)
    assert.equal(current().panes.length, 1)
    assert.equal(Object.keys(useDispatch.getState().launching).length, 1)
  } finally { useStore.setState({ launchAgents }); cancelQueue(w.id) }
})

test('preparing a reused pane does not consume an extra pane or parallel slot', async () => {
  for (const paneCount of [1, 15]) {
    const w = reset(['codex'], 2)
    w.panes.push(...Array.from({ length: paneCount - 1 }, (_, i) => ({ id: `shell${i}`, agent: 'shell' as const })))
    w.tasks.forEach((t) => { t.isolated = true })
    useQuota.setState((s) => ({ settings: { ...s.settings, maxParallel: 2 } }))
    const finishes: ((value: unknown) => void)[] = []
    Object.assign(window.api, { tasks: { prepare: () => new Promise((resolve) => { finishes.push(resolve) }) } })
    runPlan(w)
    assert.equal(finishes.length, 2)
    assert.equal(Object.values(useDispatch.getState().preparing).filter((p) => p.targetPaneId).length, 1)
    assert.equal(useDispatch.getState().queue.length, 0)
    cancelQueue(w.id)
    finishes.forEach((finish, i) => finish({ path: `/checkout${i}`, branch: `wsa/task-t${i}`, repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(current().panes.length, paneCount)
  }
})

test('shared readiness helper excludes prerequisites, run errors, merged and non-todo tasks', () => {
  const w = reset([], 5)
  w.tasks[1].dependsOn = ['t0']
  w.tasks[2].runError = 'Retry manually'
  w.tasks[3].worktree = { path: '.', branch: 'task', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main', mergedCommit: 'def' }
  w.tasks[4].status = 'review'
  assert.deepEqual(readyTasks(w).map((t) => t.id), ['t0'])
})

test('terminal-only CLI panes receive manual shared tasks but never automatic isolated work', async () => {
  for (const agent of ['cursor', 'gemini-cli', 'copilot', 'aider'] as const) {
    const w = reset(['codex'], 1)
    w.panes[0].agent = agent
    w.tasks[0].isolated = true
    assert.throws(() => sendTaskToPane(w.id, 't0', 'p0'), /coding agent/)
    assert.deepEqual(sent, [])
    w.tasks[0].isolated = false
    sendTaskToPane(w.id, 't0', 'p0')
    await flush()
    assert.deepEqual(sent, ['p0'])
  }
})

test('manual isolated send waits through trust prompts and does not depend on quota inclusion', async () => {
  const w = reset(['codex'], 1)
  w.tasks[0].isolated = true
  useQuota.setState((s) => ({ settings: { ...s.settings, included: { claude: false, codex: false, antigravity: false } } }))
  Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout', branch: 'wsa/task-t0', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' }) } })
  sendTaskToPane(w.id, 't0', 'p0')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const pane = current().panes[0]
  assert.equal(pane.cwd, '/checkout')
  useStore.getState().setStatus(pane.id, 'waiting')
  pump()
  assert.equal(sent.length, 0)
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [pane.id])
  assert.equal(current().tasks[0].status, 'in_progress')
})

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function accounts(a: number, b: number, reverse = false, auto = false): Workspace {
  const w = reset(['codex', 'codex'], 1)
  w.panes[0].accountId = 'A'
  w.panes[1].accountId = 'B'
  if (reverse) w.panes.reverse()
  const reading = (id: string, left: number): CodexAccountQuota => ({
    agent: 'codex', account: { id, label: id }, fiveHour: null,
    weekly: { usedPercent: 100 - left, resetsAt: null }, observedAt: 1000,
    source: 'codex-live', stale: false, rejected: false
  })
  const codex = reading('A', a)
  useQuota.setState(({ settings }) => ({
    readings: { claude: { ...codex, agent: 'claude' }, codex, codexAccounts: [codex, reading('B', b)] },
    settings: { ...settings, included: { claude: false, codex: true, antigravity: false },
      manual: { claude: null, codex: null, antigravity: null }, reservePercent: 10, autoDispatch: { w: auto } }
  }))
  return w
}

for (const auto of [false, true]) for (const reverse of [false, true]) {
  test(`account quota matrix auto=${auto} reverse=${reverse}`, async () => {
    for (const [a, b] of [[0, 80], [80, 0], [80, 80], [0, 0], [5, 80]]) {
      const w = accounts(a, b, reverse, auto)
      const plan = planFor(w)
      if (auto) pump()
      else runPlan(w)
      pump()
      await flush()
      if (!a && !b) {
        assert.ok(plan.shares.find((s) => s.agent === 'codex')?.reason)
        assert.deepEqual(sent, [])
      } else {
        const id = plan.accountIds?.get('t0')
        assert.ok(id && (id === 'A' ? a : b) >= 10)
        assert.deepEqual(sent, [w.panes.find((p) => p.accountId === id)?.id])
        assert.equal(current().tasks[0].delivery?.accountId, id)
      }
    }
  })
}

for (const mode of ['manual', 'plan', 'auto']) {
  test(`${mode} reserves synchronously and releases on a negative receipt`, async () => {
    const w = accounts(80, 0, false, mode === 'auto')
    Object.assign(window.api.pty, { submitTask: async (id: string, _text: string, attemptId: string) => {
      sent.push(id)
      return { attemptId, submitted: false }
    } })
    if (mode === 'manual') sendTaskToPane('w', 't0', 'p0')
    else if (mode === 'plan') runPlan(w)
    else pump()
    assert.equal(current().tasks[0].delivery?.state, 'sending')
    assert.equal(current().tasks[0].status, 'todo')
    assert.throws(() => sendTaskToPane('w', 't0', 'p1'))
    pump()
    await flush()
    pump()
    await flush()
    assert.deepEqual(sent, ['p0'])
    const failed = current().tasks[0]
    assert.equal(failed.delivery?.state, 'failed')
    assert.ok(failed.runError)
    assert.equal(failed.status, 'todo')
    assert.deepEqual(useDispatch.getState().dispatched, {})
    sendTaskToPane('w', 't0', 'p0')
    assert.notEqual(current().tasks[0].delivery?.attemptId, failed.delivery?.attemptId)
    await flush()
    assert.deepEqual(sent, ['p0', 'p0'])
  })
}

test('override honors reserve, account hits, missing and stale readings, and ignores saved profiles', () => {
  for (const kind of ['reserve', 'hit', 'missing', 'stale', 'swarm', 'saved']) {
    const w = accounts(0, kind === 'reserve' ? 9 : 80)
    const readings = useQuota.getState().readings!
    if (kind === 'hit') useQuota.setState({ codexLimitHits: { B: Date.now() } })
    if (kind === 'missing') readings.codexAccounts!.pop()
    if (kind === 'stale') readings.codexAccounts![1].stale = true
    if (kind === 'swarm') w.panes[1].swarmId = 'team'
    if (kind === 'saved') w.panes.pop()
    useQuota.setState(({ settings }) => ({ settings: { ...settings, overrides: { t0: 'codex' }, maxParallel: 3 } }))
    assert.equal(runPlan(w), 0, kind)
    assert.equal(current().tasks[0].delivery, undefined)
    assert.deepEqual(useDispatch.getState().launching, {})
  }
})

test('new pane pins only the preferred profile and rechecks account after launch', async () => {
  const w = accounts(80, 80)
  w.panes = []
  runPlan(w)
  const pane = current().panes[0]
  assert.equal(pane.accountId, 'A')
  useStore.getState().setPaneAccount(pane.id, 'B')
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [])
  assert.ok(current().tasks[0].runError)
})

test('legacy unlabelled reading still runs one unlabelled pane', async () => {
  const w = accounts(80, 0)
  w.panes.pop()
  delete w.panes[0].accountId
  const readings = useQuota.getState().readings!
  delete readings.codexAccounts
  delete readings.codex.account
  runPlan(w)
  await flush()
  assert.deepEqual(sent, ['p0'])
})

test('account or quota changes during worktree preparation prevent a restart', async () => {
  for (const change of ['account', 'quota']) {
    const w = accounts(0, 80)
    w.tasks[0].isolated = true
    Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout' }) } })
    runPlan(w)
    if (change === 'account') useStore.getState().setPaneAccount('p1', 'A')
    else useQuota.setState({ codexLimitHits: { B: Date.now() } })
    await flush()
    assert.deepEqual(sent, [])
    assert.equal(current().panes[1].id, 'p1')
    assert.ok(current().tasks[0].runError)
    assert.deepEqual(useDispatch.getState().preparing, {})
  }
})

test('checkpoint precedes submission and revalidates the reserved pane and quota', async () => {
  for (const change of ['account', 'quota', 'exit', 'override', 'error']) {
    const w = accounts(0, 80)
    let saved = false
    Object.assign(window.api.store, { checkpoint: async () => {
      saved = current().tasks[0].delivery?.state === 'sending'
      if (change === 'error') throw new Error('offline')
    } })
    runPlan(w)
    if (change === 'account') useStore.getState().setPaneAccount('p1', 'A')
    if (change === 'quota') useQuota.setState({ codexLimitHits: { B: Date.now() } })
    if (change === 'exit') useStore.getState().setStatus('p1', 'exited')
    if (change === 'override') useQuota.setState(({ settings }) => ({ settings: { ...settings, overrides: { t0: 'claude' } } }))
    await flush()
    assert.ok(saved)
    assert.deepEqual(sent, [])
    assert.ok(current().tasks[0].runError)
    assert.equal(current().tasks[0].status, 'todo')
  }
})

test('receipt alone promotes the task and increments dispatched work once', async () => {
  const w = accounts(0, 80)
  let confirm!: () => void
  Object.assign(window.api.pty, { submitTask: (id: string, _text: string, attemptId: string, accountId: string) =>
    new Promise((resolve) => {
      sent.push(id, accountId)
      confirm = () => resolve({ attemptId, submitted: true })
    }) })
  runPlan(w)
  await flush()
  assert.deepEqual(sent, ['p1', 'B'])
  assert.deepEqual(useDispatch.getState().dispatched, {})
  assert.equal(current().tasks[0].status, 'todo')
  assert.equal(runPlan(current()), 0)
  assert.equal(runPlan(w), 0)
  confirm()
  await flush()
  assert.equal(current().tasks[0].delivery?.state, 'submitted')
  assert.equal(current().tasks[0].status, 'in_progress')
  assert.deepEqual(useDispatch.getState().dispatched, { w: { codex: 1 } })
})

test('stale, lost and late acknowledgements require reconciliation even after another pump', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  for (const change of ['timeout', 'exit', 'account', 'mismatch', 'reject', 'removed']) {
    accounts(80, 80, false, true)
    let confirm!: () => void
    Object.assign(window.api.pty, { submitTask: (id: string, _text: string, attemptId: string) =>
      new Promise((resolve, reject) => {
        sent.push(id)
        confirm = () => change === 'reject' ? reject(new Error('lost')) :
          resolve({ attemptId: change === 'mismatch' ? 'old' : attemptId, submitted: true })
      }) })
    pump()
    await flush()
    if (change === 'timeout') {
      context.mock.timers.tick(60_000)
      await flush()
      assert.equal(current().tasks[0].delivery?.state, 'sending')
      context.mock.timers.tick(5_000)
      await flush()
      assert.equal(current().tasks[0].delivery?.state, 'unknown')
    }
    if (change === 'exit') useStore.getState().setStatus('p0', 'exited')
    if (change === 'account') useStore.getState().setPaneAccount('p0', 'B')
    if (change === 'removed') current().panes.shift()
    confirm()
    await flush()
    assert.equal(current().tasks[0].delivery?.state, 'unknown', change)
    assert.equal(current().tasks[0].status, 'todo')
    assert.ok(current().tasks[0].runError)
    useStore.getState().updateTask('w', 't0', { runError: undefined })
    assert.throws(() => sendTaskToPane('w', 't0', 'p1'))
    assert.equal(runPlan(current()), 0)
    pump()
    await flush()
    assert.deepEqual(sent, ['p0'])
    assert.deepEqual(useDispatch.getState().dispatched, {})
  }
})

test('a worktree PTY closing before Enter leaves the checkout available for explicit retry', async () => {
  const w = accounts(0, 80, false, true)
  w.tasks[0].isolated = true
  Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout' }) } })
  Object.assign(window.api.pty, { submitTask: async (id: string, _text: string, attemptId: string) => {
    sent.push(id)
    useStore.getState().setStatus(id, 'exited')
    return { attemptId, submitted: false }
  } })
  pump()
  await flush()
  const pane = current().panes[1]
  assert.equal(pane.accountId, 'B')
  assert.equal(pane.cwd, '/checkout')
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  pump()
  assert.deepEqual(sent, [pane.id])
  assert.deepEqual(useDispatch.getState().dispatched, {})
  assert.equal(current().tasks[0].delivery?.state, 'failed')
  assert.equal(current().tasks[0].status, 'todo')
  assert.equal(current().tasks[0].worktree?.path, '/checkout')
})

test('checking a recovered checkout never authorizes an automatic retry', async () => {
  const w = accounts(0, 80, false, true)
  const worktree = { path: '/checkout', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main', branch: 'wsa/task-t0' }
  Object.assign(w.tasks[0], { isolated: true, worktree, delivery: { state: 'unknown', attemptId: 'old', paneId: 'gone' } })
  let prepared = 0
  Object.assign(window.api, { tasks: {
    prepare: async () => { prepared++; return worktree },
    verify: async () => ({ status: 'passed', results: [] })
  } })
  resolveUnknownDelivery('w', 't0')
  const checks = verifyTask('w', 't0')
  pump()
  await checks
  await flush()
  pump()
  await flush()
  const pane = current().panes[1]
  useStore.getState().setStatus(pane.id, 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [])
  assert.equal(prepared, 0)
  assert.ok(current().tasks[0].runError)
  assert.equal(current().tasks[0].verification?.status, 'passed')
  assert.equal(current().tasks[0].status, 'todo')
})

test('running checks prevent new plans and queued sends', async () => {
  const w = accounts(0, 80)
  useStore.getState().setStatus('p1', 'working')
  runPlan(w)
  assert.equal(useDispatch.getState().queue.length, 1)
  useStore.getState().updateTask('w', 't0', { verification: { status: 'running', results: [] } })
  useStore.getState().setStatus('p1', 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [])
  assert.deepEqual(readyTasks(current()), [])
  assert.equal(useDispatch.getState().queue.length, 1)
  useStore.getState().updateTask('w', 't0', { verification: { status: 'passed', results: [] } })
  pump()
  await flush()
  assert.deepEqual(sent, ['p1'])
  assert.equal(useDispatch.getState().queue.length, 0)
})

test('sending records both pane IDs before the persistence microtask and checkpoint', async () => {
  const w = accounts(0, 80)
  const order: string[] = []
  const unsubscribe = useStore.subscribe(() => {
    const task = current().tasks[0]
    if (task.delivery?.state === 'sending') {
      order.push([task.paneId, task.delivery.paneId].join('/'))
      queueMicrotask(() => order.push('save'))
    }
  })
  try {
    Object.assign(window.api.store, { checkpoint: async () => { order.push('checkpoint') } })
    runPlan(w)
    await flush()
    assert.deepEqual(order, ['p1/p1', 'save', 'checkpoint'])
  } finally {
    unsubscribe()
  }
})

async function delayedReceipt(auto = true) {
  accounts(80, 0, false, auto)
  let release!: (submitted: boolean, id: string) => void
  let checks = 0
  Object.assign(window.api, { tasks: { verify: async () => {
    checks++
    return { status: 'passed', results: [] }
  } } })
  window.api.pty.submitTask = (paneId) => new Promise((resolve) => {
    sent.push(paneId)
    release = (submitted, attemptId) => resolve({ attemptId, submitted })
  })
  if (auto) pump()
  else sendTaskToPane('w', 't0', 'p0')
  await flush()
  const card = () => current().tasks[0]
  const attempt = card().delivery!.attemptId
  assert.equal(card().delivery?.state, 'sending')
  return {
    card, attempt, checks: () => checks,
    status(next: 'idle' | 'working' | 'waiting' | 'starting' | 'exited', tag: string | null = attempt, pane = 'p0') {
      applyTaskPaneStatus(pane, useStore.getState().statuses[pane], next, tag ?? undefined)
    },
    async receipt(submitted = true, id = attempt) {
      release(submitted, id)
      await flush()
    }
  }
}

for (const auto of [false, true]) {
  test(`working and idle before receipt verify once after quiet (auto=${auto})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = await delayedReceipt(auto)
    run.status('working', null)
    run.status('working')
    run.status('idle')
    t.mock.timers.tick(3500)
    assert.equal(run.card().delivery?.state, 'sending')
    assert.equal(run.checks(), 0)
    await run.receipt()
    t.mock.timers.tick(2999)
    assert.equal(run.checks(), 0)
    t.mock.timers.tick(1)
    await flush()
    assert.equal(run.checks(), 1)
    assert.equal(run.card().status, 'review')
    assert.equal(run.card().delivery, undefined)
    pump()
    t.mock.timers.tick(70_000)
    await flush()
    assert.equal(run.checks(), 1)
    assert.deepEqual(sent, ['p0'])
  })
}

test('short paste or input redraws after receipt leave the full confirmation window open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await delayedReceipt()
  await run.receipt()
  run.status('working', null)
  run.status('idle', null)
  t.mock.timers.tick(29_999)
  assert.equal(run.card().delivery?.state, 'submitted')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(run.card().delivery?.state, 'unknown')
  assert.equal(run.checks(), 0)
  assert.deepEqual(sent, ['p0'])
})

for (const receiptAt of ['waiting', 'idle']) {
  test(`idle to waiting before receipt keeps confirmed work active (receipt at ${receiptAt})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = await delayedReceipt()
    run.status('working')
    run.status('idle')
    run.status('waiting', null)
    if (receiptAt === 'waiting') {
      await run.receipt()
      t.mock.timers.tick(35_000)
      assert.equal(run.card().status, 'in_progress')
      assert.equal(run.card().delivery?.state, 'running')
      assert.equal(run.checks(), 0)
    }
    run.status('idle', null)
    if (receiptAt === 'idle') await run.receipt()
    t.mock.timers.tick(2999)
    assert.equal(run.checks(), 0)
    t.mock.timers.tick(1)
    await flush()
    assert.equal(run.card().status, 'review')
    assert.equal(run.checks(), 1)
    assert.deepEqual(sent, ['p0'])
  })
}

test('approval declined before the receipt still verifies after quiet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await delayedReceipt(false)
  run.status('working')
  run.status('waiting')
  run.status('idle')
  await run.receipt()
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(run.checks(), 1)
  assert.equal(run.card().status, 'review')
})

test('approval and follow-up after confirmation still lead to exactly one check', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await delayedReceipt()
  await run.receipt()
  run.status('working', null)
  assert.equal(run.card().delivery?.state, 'submitted')
  run.status('working')
  run.status('waiting')
  t.mock.timers.tick(35_000)
  assert.equal(run.card().delivery?.state, 'running')
  assert.equal(run.checks(), 0)
  run.status('working')
  run.status('idle')
  t.mock.timers.tick(2000)
  run.status('working', null)
  t.mock.timers.tick(4000)
  assert.equal(run.checks(), 0)
  run.status('idle', null)
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(run.card().status, 'review')
  assert.equal(run.checks(), 1)
  assert.deepEqual(sent, ['p0'])
})

test('work spanning the receipt and resuming in the quiet period restarts the full delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await delayedReceipt()
  run.status('idle')
  run.status('working')
  await run.receipt()
  assert.equal(run.card().delivery?.state, 'running')
  run.status('idle')
  t.mock.timers.tick(2900)
  run.status('working')
  t.mock.timers.tick(4000)
  run.status('idle')
  t.mock.timers.tick(2999)
  assert.equal(run.checks(), 0)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(run.checks(), 1)
  assert.equal(run.card().status, 'review')
})

test('activity cannot override a failed or uncertain receipt and cannot cause replay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const change of ['negative', 'wrong id', 'timeout', 'starting', 'exited', 'account', 'hydrate']) {
    const run = await delayedReceipt()
    run.status('working')
    run.status('idle')
    if (change === 'timeout') { t.mock.timers.tick(65_000); await flush() }
    if (change === 'starting' || change === 'exited') { run.status(change, null); run.status('idle', null) }
    if (change === 'account') useStore.getState().setPaneAccount('p0', 'B')
    if (change === 'hydrate') useStore.getState().hydrate({ workspaces: [current()] })
    await run.receipt(change !== 'negative', change === 'wrong id' ? 'wrong' : run.attempt)
    t.mock.timers.tick(70_000)
    pump()
    await flush()
    assert.equal(run.card().delivery?.state, change === 'negative' ? 'failed' : 'unknown', change)
    assert.equal(run.card().status, 'todo')
    assert.equal(run.checks(), 0)
    assert.deepEqual(sent, ['p0'])
  }
})

test('Enter alone, untagged output, stale attempts and other panes leave a way to reconcile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const kind of ['enter', 'untagged', 'old', 'other pane', 'mixed']) {
    const run = await delayedReceipt()
    const tag = kind === 'untagged' ? null : kind === 'old' ? 'old' : run.attempt
    const pane = kind === 'other pane' ? 'p1' : 'p0'
    if (kind !== 'enter') {
      run.status('working', kind === 'mixed' ? null : tag, pane)
      run.status('idle', tag, pane)
    }
    await run.receipt()
    t.mock.timers.tick(70_000)
    await flush()
    assert.equal(run.checks(), 0, kind)
    assert.equal(run.card().delivery?.state, 'unknown', kind)
    resolveUnknownDelivery('w', 't0')
    pump()
    await flush()
    assert.deepEqual(sent, ['p0'])
  }
})

test('the quiet period belongs to one session, account and attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const boundary of ['other attempt', 'starting', 'account', 'hydrate']) {
    const run = await delayedReceipt()
    run.status('working')
    run.status('idle')
    await run.receipt()
    t.mock.timers.tick(2999)
    if (boundary === 'other attempt') run.status('working', 'other')
    if (boundary === 'starting') { run.status('starting', null); run.status('idle', null) }
    if (boundary === 'account') useStore.getState().setPaneAccount('p0', 'B')
    if (boundary === 'hydrate') useStore.getState().hydrate({ workspaces: [current()] })
    t.mock.timers.tick(1)
    await flush()
    assert.equal(run.card().delivery?.state, 'unknown', boundary)
    assert.equal(run.checks(), 0)
    assert.deepEqual(sent, ['p0'])
  }
})

test('an explicit retry on the same pane cannot consume evidence from its failed predecessor', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await delayedReceipt()
  run.status('working')
  run.status('idle')
  await run.receipt(false)
  window.api.pty.submitTask = async (id, _text, attemptId) => {
    sent.push(id)
    assert.notEqual(attemptId, run.attempt)
    run.status('working', run.attempt)
    run.status('idle', run.attempt)
    return { attemptId, submitted: true }
  }
  sendTaskToPane('w', 't0', 'p0')
  await flush()
  t.mock.timers.tick(70_000)
  await flush()
  assert.equal(run.checks(), 0)
  assert.equal(run.card().delivery?.state, 'unknown')
  assert.deepEqual(sent, ['p0', 'p0'])
})

test('working before a positive receipt promotes the task directly to running', async () => {
  const w = accounts(0, 80)
  Object.assign(window.api.pty, { submitTask: async (id: string, _text: string, attemptId: string) => {
    applyTaskPaneStatus(id, 'idle', 'working', attemptId)
    return { attemptId, submitted: true }
  } })
  runPlan(w)
  await flush()
  assert.equal(current().tasks[0].delivery?.state, 'running')
  assert.equal(current().tasks[0].status, 'in_progress')
  assert.deepEqual(useDispatch.getState().dispatched, { w: { codex: 1 } })
})

test('disabling isolation during preparation discards the checkout without restarting', async () => {
  const w = reset(['codex'], 1)
  w.tasks[0].isolated = true
  Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout' }) } })
  runPlan(w)
  useStore.getState().updateTask('w', 't0', { isolated: false })
  await flush()
  assert.equal(current().tasks[0].worktree, undefined)
  assert.equal(current().panes[0].id, 'p0')
  assert.deepEqual(useDispatch.getState().preparing, {})
  assert.deepEqual(sent, [])
})

test('lowering maxParallel from two to one drains idle launches sequentially through checkpoint', async () => {
  const w = reset([], 2)
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 2, overrides: { t0: 'codex', t1: 'codex' } } }))
  runPlan(w)
  const ids = Object.keys(useDispatch.getState().launching)
  assert.equal(ids.length, 2)
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 1 } }))
  for (const id of ids) useStore.getState().setStatus(id, 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [ids[0]])
  assert.equal(current().tasks[0].status, 'in_progress')
  useStore.getState().moveTask('w', 't0', 'done')
  pump()
  await flush()
  assert.deepEqual(sent, ids)
})

test('failed checkpoint releases the reservation without submitting', async () => {
  const w = accounts(80, 80)
  Object.assign(window.api.store, { checkpoint: async () => { throw new Error('disk full') } })
  runPlan(w)
  await flush()
  assert.equal(current().tasks[0].delivery?.state, 'failed')
  assert.match(current().tasks[0].runError ?? '', /save/i)
  assert.deepEqual(sent, [])
  assert.deepEqual(useDispatch.getState().dispatched, {})
})

test('distinct Codex accounts share units independently of pane order and duplicate panes', () => {
  const w = accounts(20, 80)
  w.tasks = Array.from({ length: 12 }, (_, i) => task('t' + i))
  useQuota.setState(({ settings }) => ({ settings: { ...settings, included: { ...settings.included, claude: true } } }))
  const base = planFor(w)
  assert.equal(base.shares.find((s) => s.agent === 'codex')?.headroom, 0.8)
  assert.equal(base.accountIds!.size, 10)
  assert.equal([...base.accountIds!.values()].filter((id) => id === 'A').length, 2)
  const [a, b] = w.panes
  const c = { ...a, id: 'extra' }
  useStore.getState().setStatus(c.id, 'idle')
  for (const panes of [[b, a], [a, b, c], [a, c, b], [b, c, a], [b, a, c], [c, b, a], [c, a, b]]) {
    assert.deepEqual(planFor({ ...w, panes }), base)
  }
})

test('account weights use S/M/L units and break ties by preferred account then stable id', () => {
  const w = accounts(40, 100, true)
  w.tasks = ['s', 'm', 'l'].map(task)
  useQuota.setState(({ settings }) => ({ settings: { ...settings, useSizes: true, taskSizes: { s: 'S', m: 'M', l: 'L' } } }))
  assert.deepEqual(Object.fromEntries(planFor(w).accountIds!), { s: 'B', m: 'A', l: 'B' })
  const readings = useQuota.getState().readings!
  readings.codex.weekly!.usedPercent = 0
  w.tasks = [task('l')]
  assert.equal(planFor(w).accountIds!.get('l'), 'A')
  readings.codex = { ...readings.codex, account: { id: 'Z', label: 'no pane' } }
  assert.equal(planFor(w).accountIds!.get('l'), 'A')
  useStore.getState().setStatus('p0', 'working')
  assert.equal(planFor(w).accountIds!.get('l'), 'A')
  readings.codexAccounts![1].weekly!.usedPercent = 100
  assert.notEqual(planFor(w).accountIds!.get('l'), 'B')
})

for (const auto of [false, true]) {
  test('delivery follows the weighted plan even with an extra idle pane, auto=' + auto, async () => {
    const w = accounts(20, 80, false, auto)
    w.tasks = Array.from({ length: 5 }, (_, i) => task('t' + i))
    w.panes.push({ ...w.panes[0], id: 'p2' })
    useStore.getState().setStatus('p2', 'idle')
    if (auto) pump()
    else runPlan(w)
    for (let i = 0; i < 5; i++) {
      await flush()
      useStore.getState().updateTask(w.id, 't' + i, { status: 'done' })
      pump()
    }
    assert.deepEqual(current().tasks.map((t) => t.delivery?.accountId), ['B', 'B', 'A', 'B', 'B'])
  })
}

function resetWindow(auto: boolean, resetAt: number, read: () => Promise<unknown>) {
  const w = accounts(0, 0, false, auto)
  const readings = useQuota.getState().readings!
  readings.codex.weekly = { usedPercent: 100, resetsAt: resetAt }
  useQuota.setState({ checkedAt: resetAt - 1 })
  if (!auto) useDispatch.setState({ queue: [{ workspaceId: 'w', taskId: 't0', agent: 'codex', accountId: 'A' }] })
  const calls: boolean[] = []
  Object.assign(window.api, { quota: { read: ({ force }: { force: boolean }) => {
    calls.push(force)
    return read()
  }, saveSettings: () => {} } })
  return { w, calls, response: (used: number, observedAt = Date.now()) => {
    const codex = { ...readings.codex, observedAt, weekly: { usedPercent: used, resetsAt: Date.now() + 3_600_000 } }
    return { ...readings, codex, codexAccounts: [codex, readings.codexAccounts![1]] }
  } }
}

for (const auto of [false, true]) {
  test('sleep past reset forces one read before delivery and never replays, auto=' + auto, async () => {
    let finish!: (value: unknown) => void
    const { calls, response } = resetWindow(auto, Date.now() - 86_400_000, () => new Promise((resolve) => { finish = resolve }))
    pump()
    pump()
    await flush()
    assert.deepEqual(sent, [])
    assert.deepEqual(calls, [true])
    assert.equal(current().tasks[0].delivery, undefined)
    finish(response(10))
    await flush()
    pump()
    await flush()
    assert.deepEqual(sent, ['p0'])
    assert.equal(useDispatch.getState().queue.length, 0)
    assert.equal(useDispatch.getState().dispatched.w.codex, 1)
  })
}

for (const mode of ['failed', 'exhausted', 'old', 'stale', 'reserve']) {
  test('reset keeps queued work on ' + mode + ' readings with bounded backoff', async (t) => {
    const resetAt = Date.now() - 100
    t.mock.timers.enable({ apis: ['Date'], now: resetAt + 100 })
    let recover = false
    const { calls, response } = resetWindow(false, resetAt, async () => {
      if (recover) return response(10)
      if (mode === 'failed') throw new Error('offline')
      const result = response(mode === 'exhausted' ? 100 : mode === 'reserve' ? 91 : 10, mode === 'old' ? resetAt - 1 : Date.now())
      if (mode === 'stale') result.codex.stale = true
      return result
    })
    for (const [i, wait] of [10000, 20000, 40000, 80000, 160000, 300000, 300000].entries()) {
      pump()
      await flush()
      assert.deepEqual(sent, [])
      assert.equal(useDispatch.getState().queue.length, 1)
      const pending = useQuota.getState().resetWaits[0]
      assert.match(pending.reason, /failed|exhausted|fresh|reserve/i)
      assert.equal(pending.retryAt, Date.now() + wait)
      t.mock.timers.tick(wait - 1)
      pump()
      await flush()
      assert.equal(calls.length, i + 1)
      t.mock.timers.tick(1)
    }
    recover = true
    pump()
    await flush()
    assert.deepEqual(sent, ['p0'])
    assert.deepEqual(useQuota.getState().resetWaits, [])
  })
}

test('a read started before sleep cannot authorize a queued send and cancellation survives the follow-up', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const replies: ((value: unknown) => void)[] = []
  const { calls, response } = resetWindow(false, now + 100, () => new Promise((resolve) => replies.push(resolve)))
  const pending = refresh()
  t.mock.timers.tick(120_000)
  pump()
  replies[0](response(10))
  await pending
  pump()
  await flush()
  assert.deepEqual(calls, [false, true])
  assert.deepEqual(sent, [])
  cancelQueue('w')
  replies[1](response(10))
  await flush()
  assert.deepEqual(sent, [])
  assert.deepEqual(useDispatch.getState().queue, [])
})

test('manual sends still use the chosen pane across an expired window', async () => {
  const { calls } = resetWindow(false, Date.now() - 10, async () => { throw new Error('offline') })
  cancelQueue('w')
  sendTaskToPane('w', 't0', 'p0')
  await flush()
  assert.deepEqual(sent, ['p0'])
  assert.deepEqual(calls, [])
})

for (const stage of ['checkpoint', 'worktree']) {
  test('crossing reset during ' + stage + ' preserves the reservation without replay', async (t) => {
    const now = Date.now()
    t.mock.timers.enable({ apis: ['Date'], now })
    let finish!: (value: unknown) => void
    const { w, calls, response } = resetWindow(false, now + 100, () => new Promise((resolve) => { finish = resolve }))
    useQuota.getState().readings!.codex.weekly!.usedPercent = 30
    w.tasks[0].isolated = stage === 'worktree'
    Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout' }) } })
    pump()
    t.mock.timers.tick(200)
    await flush()
    pump()
    await flush()
    assert.deepEqual(sent, [])
    assert.equal(current().tasks[0].runError, undefined)
    assert.equal(useDispatch.getState().queue.length, 1)
    assert.deepEqual(calls, [true])
    finish(response(20))
    await flush()
    if (stage === 'worktree') useStore.getState().setStatus(current().panes[0].id, 'idle')
    pump()
    await flush()
    pump()
    assert.equal(sent.length, 1)
    assert.equal(current().tasks[0].delivery?.accountId, 'A')
    assert.equal(useDispatch.getState().dispatched.w.codex, 1)
  })
}

test('auto can use another idle account for its own cards while the planned account is occupied', async () => {
  const w = accounts(20, 80, false, true)
  w.tasks = Array.from({ length: 5 }, (_, i) => task('t' + i))
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 2 } }))
  pump()
  await flush()
  assert.deepEqual(sent, ['p1', 'p0'])
  assert.equal(current().tasks[2].delivery?.accountId, 'A')
  assert.equal(current().tasks[1].delivery, undefined)
})

test('a queued fallback records the expected profile with the exact attempt', async () => {
  accounts(80, 0)
  useDispatch.setState({ queue: [{ workspaceId: 'w', taskId: 't0', agent: 'codex', accountId: 'B' }] })
  pump()
  await flush()
  const delivery = current().tasks[0].delivery!
  assert.equal(delivery.accountId, 'A')
  assert.deepEqual(useDispatch.getState().targets?.['w:t0'], { attemptId: delivery.attemptId, expectedId: 'B' })
  assert.deepEqual(useDispatch.getState().defaults?.['w:t0'], { attemptId: delivery.attemptId, accountId: 'A' })
})

test('each attempt remembers the default account of its own time, also a manual one', async () => {
  accounts(80, 0)
  sendTaskToPane('w', 't0', 'p0')
  await flush()
  const first = current().tasks[0].delivery!
  assert.deepEqual(useDispatch.getState().defaults?.['w:t0'], { attemptId: first.attemptId, accountId: 'A' })
  assert.equal(useDispatch.getState().targets?.['w:t0'], undefined)
})

test('a failed reset check for A cannot silently move its queued task to B', async () => {
  const { calls } = resetWindow(false, Date.now() - 1, async () => { throw Error('offline') })
  useQuota.getState().readings!.codexAccounts![1].weekly!.usedPercent = 10
  pump()
  await flush()
  assert.deepEqual(sent, [])
  assert.deepEqual(calls, [true])
  assert.equal(useDispatch.getState().queue[0].accountId, 'A')
})

test('auto keeps the preview for comparison if the initial refresh changes the account', async () => {
  const w = accounts(80, 20)
  const readings = useQuota.getState().readings!
  assert.equal(planFor(w).accountIds?.get('t0'), 'A')
  const spent = { ...readings.codexAccounts![0], weekly: { usedPercent: 100, resetsAt: null } }
  Object.assign(window.api, { quota: { read: async () => ({
    ...readings, codex: spent, codexAccounts: [spent, readings.codexAccounts![1]]
  }), saveSettings: () => {} } })
  setAutoDispatch('w', true)
  await flush()
  assert.deepEqual(sent, ['p1'])
  assert.equal(useDispatch.getState().targets?.['w:t0']?.expectedId, 'A')
})

test('auto enabled after reset forces a live read and honors disable during the request', async () => {
  let finish!: (value: unknown) => void
  const { calls, response } = resetWindow(false, Date.now() - 100, () => new Promise((resolve) => { finish = resolve }))
  cancelQueue('w')
  setAutoDispatch('w', true)
  pump()
  setAutoDispatch('w', false)
  finish(response(10))
  await flush()
  assert.deepEqual(sent, [])
  assert.deepEqual(calls, [true])
})

test('a Codex-only snapshot still checks resets without a Claude entry', async () => {
  const w = accounts(80, 80)
  Reflect.deleteProperty(useQuota.getState().readings!, 'claude')
  runPlan(w)
  await flush()
  assert.deepEqual(sent, ['p0'])
})

test('Claude rejection without a window reset also needs fresh limits', async () => {
  reset(['claude'], 1)
  const now = Date.now()
  const claude = { agent: 'claude' as const, fiveHour: { usedPercent: 50, resetsAt: null }, weekly: null,
    rejected: true, rejectedUntil: now - 1, stale: false, observedAt: now - 500, source: 'claude-usage' as const }
  const codex = { ...claude, agent: 'codex' as const, rejected: false }
  useQuota.setState(({ settings }) => ({ readings: { claude, codex },
    settings: { ...settings, autoDispatch: { w: true }, overrides: { t0: 'claude' } } }))
  let finish!: (value: unknown) => void
  Object.assign(window.api, { quota: { read: () => new Promise((resolve) => { finish = resolve }), saveSettings: () => {} } })
  pump()
  await flush()
  assert.deepEqual(sent, [])
  finish({ claude: { ...claude, observedAt: Date.now(), rejected: false }, codex })
  await flush()
  assert.deepEqual(sent, ['p0'])
})

test('an occupied account keeps its share and cards with or without extra idle panes', () => {
  const w = accounts(80, 30)
  w.tasks = ['s', 'm', 'l'].map(task)
  useQuota.setState(({ settings }) => ({ settings: { ...settings, useSizes: true, taskSizes: { s: 'S', m: 'M', l: 'L' },
    included: { ...settings.included, claude: true } } }))
  const base = planFor(w)
  useStore.getState().setStatus('p0', 'working')
  assert.equal(planFor(w).codexAccounts?.find((a) => a.id === 'A')?.idle, false)
  useStore.getState().setStatus('extra', 'idle')
  const [a, b] = w.panes
  const extra = { ...a, id: 'extra' }
  for (const panes of [[b, a], [a, b, extra], [extra, b, a], [b, extra, a], [a, b]]) {
    const next = planFor({ ...w, panes })
    assert.deepEqual(next.shares, base.shares)
    assert.deepEqual(next.assignments, base.assignments)
    assert.deepEqual(next.accountIds, base.accountIds)
  }
})

for (const cap of ['parallel', 'panes']) {
  test('unlaunchable default gives its queue to the other account at the ' + cap + ' cap', async () => {
    const w = accounts(90, 30)
    w.panes.shift()
    if (cap === 'panes') {
      useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 2 } }))
      assert.equal(planFor(w).accountIds?.get('t0'), 'A')
      while (w.panes.length < MAX_PANES) w.panes.push({ id: 's' + w.panes.length, agent: 'shell' })
    }
    useStore.getState().setStatus('p1', 'working')
    assert.equal(planFor(w).accountIds?.get('t0'), 'B')
    useDispatch.setState({ queue: [{ workspaceId: 'w', taskId: 't0', agent: 'codex', accountId: 'A' }] })
    pump()
    await flush()
    assert.deepEqual(sent, [])
    assert.equal(useDispatch.getState().queue[0].accountId, 'B')
    useStore.getState().setStatus('p1', 'idle')
    pump()
    await flush()
    assert.deepEqual(sent, ['p1'])
    assert.equal(useDispatch.getState().targets?.['w:t0']?.expectedId, 'A')
  })
}

for (const stage of ['checkpoint', 'preparation', 'launch', 'reset']) {
  test('disabling auto during ' + stage + ' releases only automatic work', async (t) => {
    const now = Date.now()
    t.mock.timers.enable({ apis: ['Date'], now })
    for (const auto of [true, false]) {
      let finish!: (value: unknown) => void
      const { w, response } = resetWindow(auto, now + 100, () => new Promise((resolve) => { finish = resolve }))
      useQuota.getState().readings!.codex.weekly!.usedPercent = 10
      w.tasks[0].isolated = stage === 'preparation'
      if (stage === 'launch') w.panes[0].cwd = '/other'
      Object.assign(window.api, { tasks: { prepare: async () => ({ path: '/checkout' }) } })
      pump()
      if (stage === 'reset') {
        t.mock.timers.tick(200)
        await flush()
        assert.equal(useDispatch.getState().queue.length, 1)
      }
      const paneBeforeDisable = current().panes[0]
      setAutoDispatch('w', false)
      if (stage === 'reset') finish(response(10))
      await flush()
      useStore.getState().setStatus(current().panes[0].id, 'idle')
      pump()
      await flush()
      assert.equal(sent.length, auto ? 0 : 1)
      assert.equal(useDispatch.getState().queue.length, 0)
      assert.equal(current().tasks[0].runError, undefined)
      if (auto) {
        assert.equal(current().tasks[0].status, 'todo')
        assert.equal(current().tasks[0].delivery, undefined)
        assert.equal(current().panes[0].id, paneBeforeDisable.id)
      }
      t.mock.timers.setTime(now)
    }
  })
}

function providerReset(agent: 'claude' | 'antigravity', result: 'fresh' | 'stale' | 'failed' | 'full' | 'empty') {
  const w = reset([agent], 1)
  const now = Date.now()
  const reading = (usedPercent: number, expired: boolean) => {
    const window = { usedPercent, resetsAt: expired ? now - 1 : now + 60000 }
    const group = (id: string, usedPercent: number) => ({ id, label: id, limits: [{ id: 'short', label: 'short',
      kind: 'five-hour' as const, status: 'active' as const, window: { ...window, usedPercent } }] })
    return { agent, observedAt: expired ? now - 500 : now, source: agent === 'claude' ? 'claude-usage' as const : 'antigravity-usage' as const,
      fiveHour: agent === 'claude' ? window : { usedPercent: 100, resetsAt: now + 60000 }, weekly: null,
      groups: agent === 'antigravity' ? [group('other', 100), group('chosen', usedPercent)] : undefined,
      rejected: agent === 'antigravity' || usedPercent >= 100, stale: false }
  }
  const old = reading(100, true)
  const readings = { codex: { ...old, agent: 'codex' as const, groups: undefined, fiveHour: null },
    claude: { ...old, agent: 'claude' as const, groups: undefined, fiveHour: null }, [agent]: old }
  useQuota.setState(({ settings, availability }) => ({ readings, availability: { ...availability!, antigravity: true },
    settings: { ...settings, manual: { claude: null, codex: null, antigravity: null }, antigravityQuotaGroup: 'chosen',
      included: { ...settings.included, [agent]: true }, overrides: { t0: agent }, autoDispatch: { w: true } } }))
  Object.assign(window.api, { quota: { saveSettings: () => {}, read: async () => {
    if (result === 'failed') throw Error('offline')
    if (result === 'empty') return { ...readings, [agent]: { ...old, observedAt: null, rejected: false,
      source: 'unknown', error: 'CLI unavailable', groups: undefined, fiveHour: null } }
    const value = result === 'stale' ? { ...old, error: 'offline', stale: true } : reading(result === 'full' ? 100 : 20, false)
    return { ...readings, [agent]: value }
  } } })
  return w
}

for (const agent of ['claude', 'antigravity'] as const) {
  for (const result of ['fresh', 'stale', 'failed', 'full', 'empty'] as const) {
    test(agent + ' selected limits after reset are ' + result + ' without a session', async () => {
      const w = providerReset(agent, result)
      pump()
      await flush()
      pump()
      await flush()
      assert.equal(sent.length, result === 'fresh' ? 1 : 0)
      if (result === 'fresh') return
      assert.ok(useQuota.getState().resetWaits.length)
      runPlan(w)
      await flush()
      assert.equal(sent.length, result === 'full' ? 0 : 1)
    })
  }
}

for (const result of ['stale', 'fresh', 'failed', 'timeout', 'Run plan', 'manual'] as const) {
  test('startup with a manual estimate waits only for automatic work: ' + result, async (t) => {
    if (result === 'timeout') t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const w = providerReset('claude', result === 'stale' || result === 'failed' ? result : 'fresh')
    useQuota.setState(({ settings }) => ({ readings: null, readError: undefined, checkedAt: null,
      settings: { ...settings, manual: { ...settings.manual, claude: 20 } } }))
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const read = window.api.quota.read
    Object.assign(window.api.quota, { read: () => pending.then(() => read({ force: false })) })
    pump()
    const first = refresh()
    pump()
    await flush()
    const early = sent.slice()
    if (result === 'Run plan') runPlan(w)
    if (result === 'manual' && !early.length) sendTaskToPane(w.id, 't0', 'p0')
    await flush()
    const duringRead = sent.slice()
    if (result === 'timeout') t.mock.timers.tick(45_000)
    else release()
    await first
    pump()
    await flush()
    assert.deepEqual(early, [])
    assert.deepEqual(duringRead, result === 'Run plan' || result === 'manual' ? ['p0'] : [])
    assert.deepEqual(sent, result === 'stale' ? [] : ['p0'])
    if (result === 'stale') assert.match(useQuota.getState().resetWaits[0].reason, /no fresh limits/i)
  })
}

test('first stale Claude read after restart holds auto-dispatch but permits an explicit Run plan', async () => {
  const w = providerReset('claude', 'stale')
  useQuota.setState({ readings: null })
  await refresh()
  pump()
  await flush()
  assert.equal(sent.length, 0)
  assert.match(useQuota.getState().resetWaits[0].reason, /no fresh limits/i)
  assert.equal(runPlan(w), 1)
  await flush()
  assert.deepEqual(sent, ['p0'])
})

test('failed read keeps the last good time and numbers until a successful retry', async () => {
  accounts(80, 20)
  const readings = useQuota.getState().readings
  useQuota.setState({ checkedAt: 1000 })
  Object.assign(window.api, { quota: { read: async () => { throw Error('offline') }, saveSettings: () => {} } })
  await refresh(true)
  assert.equal(useQuota.getState().checkedAt, 1000)
  assert.deepEqual(useQuota.getState().readings, readings)
  assert.match(useQuota.getState().readError ?? '', /offline/)
  Object.assign(window.api.quota, { read: async () => readings })
  await refresh(true)
  assert.ok(!useQuota.getState().readError)
})

test('an explicit click can release a waiting card once without authorizing another reset', async () => {
  const w = providerReset('claude', 'failed')
  useDispatch.setState({ queue: [{ workspaceId: w.id, agent: 'claude', taskId: 't0', auto: true }] })
  useStore.getState().setStatus('p0', 'working')
  pump()
  await flush()
  assert.equal(runPlan(w), 1)
  setAutoDispatch(w.id, false)
  assert.equal(useDispatch.getState().queue.length, 1)
  useQuota.getState().readings!.claude.fiveHour!.resetsAt = Date.now()
  useStore.getState().setStatus('p0', 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, [])
  assert.equal(runPlan(w), 1)
  pump()
  await flush()
  assert.deepEqual(sent, ['p0'])
})

test('a stale Claude reset cannot override the weekly reserve or exclusion', async () => {
  for (const reason of ['weekly', 'excluded']) {
    const w = providerReset('claude', 'failed')
    if (reason === 'weekly') useQuota.getState().readings!.claude.weekly = { usedPercent: 99, resetsAt: null }
    else useQuota.getState().settings.included.claude = false
    pump()
    await flush()
    assert.equal(runPlan(w), 0)
    await flush()
    assert.deepEqual(sent, [])
  }
})

test('auto keeps the original receipt target when a launch slot disappears during refresh', async () => {
  const w = accounts(90, 30)
  w.panes.shift()
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 2 } }))
  const readings = useQuota.getState().readings!
  let finish!: (value: unknown) => void
  Object.assign(window.api, { quota: { read: () => new Promise((resolve) => { finish = resolve }), saveSettings: () => {} } })
  assert.equal(planFor(w).accountIds?.get('t0'), 'A')
  setAutoDispatch(w.id, true)
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 1 } }))
  useStore.getState().setStatus('p1', 'working')
  finish(readings)
  await flush()
  assert.deepEqual(sent, [])
  assert.equal(planFor(w).accountIds?.get('t0'), 'B')
  useStore.getState().setStatus('p1', 'idle')
  pump()
  await flush()
  assert.deepEqual(sent, ['p1'])
  const receipt = current().tasks[0].delivery!
  assert.deepEqual(useDispatch.getState().targets?.['w:t0'], { expectedId: 'A', attemptId: receipt.attemptId })
})

test('auto recomputes headroom when busy panes become idle and retains the original expectation', async () => {
  const w = accounts(90, 20, false, true)
  useStore.setState({ statuses: { p0: 'working', p1: 'working' } })
  pump()
  assert.deepEqual(useDispatch.getState().targets?.['w:t0'], { expectedId: 'A' })
  const [a, b] = useQuota.getState().readings!.codexAccounts!
  a.weekly!.usedPercent = 80
  b.weekly!.usedPercent = 10
  useStore.setState({ statuses: { p0: 'idle', p1: 'idle' } })
  pump()
  await flush()
  assert.deepEqual(sent, ['p1'])
  assert.deepEqual(useDispatch.getState().targets?.['w:t0'], {
    expectedId: 'A', attemptId: current().tasks[0].delivery!.attemptId
  })
})

test('swapping S and L replans automatic cards exactly as with no remembered targets', () => {
  const w = accounts(80, 80, false, true)
  w.tasks.push(task('t1'))
  useStore.setState({ statuses: { p0: 'working', p1: 'working' } })
  useQuota.setState(({ settings }) => ({ settings: { ...settings, useSizes: true, taskSizes: { t0: 'S', t1: 'L' } } }))
  pump()
  assert.equal(useDispatch.getState().targets?.['w:t1']?.expectedId, 'A')
  useQuota.setState(({ settings }) => ({ settings: { ...settings, taskSizes: { t0: 'L', t1: 'S' } } }))
  const replanned = planFor(w)
  useDispatch.setState({ targets: {} })
  assert.deepEqual(replanned.accountIds, planFor(w).accountIds)
  assert.equal(replanned.accountIds?.get('t0'), 'A')
})

test('a second B pane using the last launch slot removes the paneless default A from the split', () => {
  const w = accounts(90, 20)
  w.panes.shift()
  useQuota.setState(({ settings }) => ({ settings: { ...settings, maxParallel: 2 } }))
  assert.equal(planFor(w).accountIds?.get('t0'), 'A')
  w.panes.push({ ...w.panes[0], id: 'p2' })
  const plan = planFor(w)
  assert.equal(plan.accountIds?.get('t0'), 'B')
  assert.equal(plan.shares.find((s) => s.agent === 'codex')?.headroom, 0.2)
})

test('a hung reset read times out, backs off, permits Run plan and cannot overwrite a newer retry', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const w = providerReset('claude', 'fresh')
  const previous = useQuota.getState().readings!
  useQuota.setState({ checkedAt: now - 500 })
  const retry = window.api.quota.read
  let finish!: (value: unknown) => void
  let calls = 0
  Object.assign(window.api.quota, { read: () => ++calls === 1 ? new Promise((resolve) => { finish = resolve }) : retry({ force: true }) })
  pump()
  t.mock.timers.tick(35_000)
  await flush()
  assert.equal(useQuota.getState().loading, true)
  t.mock.timers.tick(10_000)
  await flush()
  const failed = useQuota.getState()
  assert.equal(failed.loading, false)
  assert.match(failed.readError ?? '', /timed out/i)
  assert.equal(failed.checkedAt, now - 500)
  assert.equal(failed.readings, previous)
  assert.equal(failed.resetWaits[0].retryAt, Date.now() + 10_000)
  pump()
  assert.equal(calls, 1)
  assert.deepEqual(sent, [])
  assert.equal(runPlan(w), 1)
  await flush()
  assert.deepEqual(sent, ['p0'])
  t.mock.timers.tick(10_000)
  pump()
  await flush()
  assert.equal(calls, 2)
  assert.equal(useQuota.getState().readError, undefined)
  finish(previous)
  await flush()
  assert.equal(useQuota.getState().readings!.claude.fiveHour!.usedPercent, 20)
  assert.deepEqual(useQuota.getState().resetWaits, [])
  assert.deepEqual(sent, ['p0'])
})

test('auto accounts for a pending send once, before and after receipt', async () => {
  const w = accounts(80, 80, false, true)
  w.tasks.push(task('t1'), task('t2'))
  let confirm!: () => void
  Object.assign(window.api.pty, { submitTask: (_id: string, _text: string, attemptId: string) =>
    new Promise((resolve) => { confirm = () => resolve({ submitted: true, attemptId }) }) })
  pump()
  await flush()
  assert.equal(current().tasks[0].delivery?.accountId, 'A')
  const before = planFor(current()).accountIds
  confirm()
  await flush()
  assert.deepEqual(before, new Map([['t1', 'B'], ['t2', 'A']]))
  assert.deepEqual(planFor(current()).accountIds, before)
})

test('a late fresh result can release automatic work if no newer request has started', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  providerReset('antigravity', 'fresh')
  const fresh = await window.api.quota.read()
  let finish!: (value: unknown) => void
  Object.assign(window.api.quota, { read: () => new Promise((resolve) => { finish = resolve }) })
  pump()
  t.mock.timers.tick(45_000)
  await flush()
  assert.match(useQuota.getState().readError ?? '', /timed out/i)
  assert.deepEqual(sent, [])
  finish(fresh)
  await flush()
  pump()
  await flush()
  assert.equal(useQuota.getState().readError, undefined)
  assert.deepEqual(useQuota.getState().resetWaits, [])
  assert.deepEqual(sent, ['p0'])
})
