import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Task, Workspace } from '@shared/types'
import type { TaskVerification } from '@shared/features/tasks'
import { useStore } from '../../store'
import { applyTaskPaneStatus, completeTask, confirmSubmission, resolveUnknownDelivery, returnTaskToTodo, taskPaneBusy, taskPaneStatus, verifyTask, watchTaskExecution } from './execution'
import { fieldsOf } from './TaskFields'

const setup = (): void => {
  const task: Task = { id: 't', title: 'Task', description: '', status: 'in_progress', paneId: 'p', checkCommands: ['check'], createdAt: 0, updatedAt: 0 }
  const workspace: Workspace = { id: 'w', name: 'w', path: '.', panes: [{ id: 'p', agent: 'codex' }], tasks: [task], layout: null, autoArrange: true }
  useStore.setState({ workspaces: [workspace], statuses: { p: 'idle' } })
}
const current = (): Task => useStore.getState().workspaces[0].tasks[0]

test('unconfirmed sends survive restart and require reconciliation before a manual retry', () => {
  setup()
  const state = useStore.getState()
  current().status = 'todo'
  current().delivery = { attemptId: 'one', paneId: 'p', state: 'sending' }
  assert.equal(taskPaneBusy(state.workspaces[0], 'p'), true)
  state.hydrate({ workspaces: state.workspaces })
  assert.equal(current().status, 'todo')
  assert.equal(current().delivery?.state, 'unknown')
  assert.match(current().runError!, /inspect/i)
  assert.equal(taskPaneBusy(useStore.getState().workspaces[0], 'p'), true)
  assert.throws(() => state.moveTask('w', 't', 'in_progress'), /inspect/i)
  resolveUnknownDelivery('w', 't')
  assert.equal(current().delivery, undefined)
  assert.ok(current().runError, 'reconciliation must not enable automatic retries')
  assert.equal(taskPaneBusy(useStore.getState().workspaces[0], 'p'), false)
})

test('losing a pane while sending invalidates the attempt even before paneId is committed', () => {
  for (const restart of [true, false]) {
    setup()
    current().status = 'todo'
    current().paneId = 'old'
    current().delivery = { attemptId: 'one', paneId: 'p', state: 'sending' }
    applyTaskPaneStatus('old', 'idle', 'exited')
    assert.equal(current().delivery?.state, 'sending')
    if (restart) useStore.getState().restartPane('w', 'p')
    else applyTaskPaneStatus('p', 'idle', 'exited')
    assert.equal(current().delivery?.state, 'unknown')
    assert.ok(current().runError)
  }
})

test('review releases the submitted task for completion after checks', async () => {
  setup()
  current().delivery = { attemptId: 'task', paneId: 'p', state: 'running' }
  Object.assign(globalThis, { window: { api: { tasks: { verify: async () => ({ status: 'passed', results: [] }) } } } })
  await verifyTask('w', 't')
  assert.equal(current().status, 'review')
  assert.equal(current().delivery, undefined)
})

test('a user who finds completed work can review it without resending or bypassing checks', async () => {
  setup()
  current().status = 'todo'
  current().runError = 'Inspect before retrying'
  current().delivery = { attemptId: 'three', paneId: 'p', state: 'unknown' }
  resolveUnknownDelivery('w', 't', 'review')
  assert.equal(current().status, 'review')
  assert.equal(current().runError, undefined)
  assert.equal(current().delivery, undefined)
  await assert.rejects(completeTask('w', 't'), /Run and pass/)
})

test('confirmed delivery requires activity for running and never silently resumes on pane replacement', () => {
  setup()
  current().delivery = { attemptId: 'two', paneId: 'p', state: 'submitted' }
  applyTaskPaneStatus('p', 'idle', 'working', 'two')
  assert.equal(current().delivery?.state, 'running')
  useStore.getState().restartPane('w', 'p')
  assert.equal(current().status, 'todo')
  assert.equal(current().delivery?.state, 'unknown')
  assert.ok(current().runError)
})

test('only tagged work confirms the attempt and a different attempt interrupts it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let checks = 0
  Object.assign(globalThis, { window: { api: { tasks: { verify: async () => {
    checks++
    return { status: 'passed', results: [] }
  } } } } })
  for (const [work, idle] of [[undefined, undefined], ['old', 'old'], ['old', 'two'], ['two', undefined], ['two', 'old'], ['two', 'two']]) {
    checks = 0
    setup()
    confirmSubmission('w', 't', { attemptId: 'two', paneId: 'p', state: 'sending' })
    applyTaskPaneStatus('p', 'idle', 'working', work)
    applyTaskPaneStatus('p', 'working', 'idle', idle)
    t.mock.timers.tick(70_000)
    await Promise.resolve()
    const valid = work === 'two' && (!idle || idle === 'two')
    assert.equal(checks, valid ? 1 : 0)
    assert.equal(current().status, valid ? 'review' : 'todo')
    if (!valid) assert.equal(current().delivery?.state, 'unknown')
  }
})

test('same-session work during verification cancels checks and discards the stale result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setup()
  let finish!: (result: TaskVerification) => void
  let checks = 0
  let cancelled = 0
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => { checks++; return new Promise<TaskVerification>((resolve) => { finish = resolve }) },
    cancelVerification: () => { cancelled++ }
  } } } })
  confirmSubmission('w', 't', { attemptId: 'two', paneId: 'p', state: 'sending' })
  applyTaskPaneStatus('p', 'idle', 'working', 'two')
  applyTaskPaneStatus('p', 'working', 'idle', 'two')
  t.mock.timers.tick(3000)
  assert.equal(checks, 1)
  applyTaskPaneStatus('p', 'idle', 'working')
  assert.equal(cancelled, 1)
  finish({ status: 'passed', results: [] })
  await Promise.resolve()
  assert.equal(current().delivery?.state, 'running')
  assert.equal(current().verification, undefined)
  applyTaskPaneStatus('p', 'working', 'idle')
  t.mock.timers.tick(3000)
  assert.equal(checks, 2)
  finish({ status: 'failed', results: [] })
  await Promise.resolve()
  assert.equal(current().status, 'review')
  assert.equal(current().verification?.status, 'failed')
})

test('waiting cancels verification and a late result cannot replace the check after approval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setup()
  const finish: Array<(result: TaskVerification) => void> = []
  let cancelled = 0
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => new Promise<TaskVerification>((resolve) => { finish.push(resolve) }),
    cancelVerification: () => { cancelled++ }
  } } } })
  confirmSubmission('w', 't', { attemptId: 'two', paneId: 'p', state: 'sending' })
  applyTaskPaneStatus('p', 'idle', 'working', 'two')
  applyTaskPaneStatus('p', 'working', 'idle', 'two')
  t.mock.timers.tick(3000)
  assert.equal(finish.length, 1)
  applyTaskPaneStatus('p', 'idle', 'waiting')
  assert.equal(cancelled, 1)
  assert.equal(current().verification, undefined)
  t.mock.timers.tick(35_000)
  assert.equal(current().status, 'in_progress')
  assert.equal(current().delivery?.state, 'running')
  applyTaskPaneStatus('p', 'waiting', 'working')
  applyTaskPaneStatus('p', 'working', 'idle')
  t.mock.timers.tick(3000)
  assert.equal(finish.length, 2)
  finish[0]({ status: 'failed', results: [] })
  await Promise.resolve()
  assert.equal(current().status, 'in_progress')
  assert.equal(current().verification?.status, 'running')
  finish[1]({ status: 'passed', results: [] })
  await Promise.resolve()
  t.mock.timers.tick(35_000)
  assert.equal(current().status, 'review')
  assert.equal(current().verification?.status, 'passed')
  assert.equal(finish.length, 2)
})

test('waiting to idle verifies only a confirmed delivery, never a boot prompt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setup()
  let checks = 0
  Object.assign(globalThis, { window: { api: { tasks: { verify: async () => {
    checks++
    return { status: 'passed', results: [] }
  } } } } })
  applyTaskPaneStatus('p', 'starting', 'waiting')
  applyTaskPaneStatus('p', 'waiting', 'idle')
  t.mock.timers.tick(3000)
  assert.equal(checks, 0)
  confirmSubmission('w', 't', { attemptId: 'two', paneId: 'p', state: 'sending' })
  applyTaskPaneStatus('p', 'idle', 'waiting')
  applyTaskPaneStatus('p', 'waiting', 'idle')
  t.mock.timers.tick(3000)
  assert.equal(checks, 0)
  assert.equal(current().delivery?.state, 'submitted')
  applyTaskPaneStatus('p', 'idle', 'working', 'two')
  applyTaskPaneStatus('p', 'working', 'waiting')
  applyTaskPaneStatus('p', 'waiting', 'idle')
  t.mock.timers.tick(2999)
  assert.equal(checks, 0)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(current().status, 'review')
  assert.equal(checks, 1)
})

test('an account switch during verification invalidates the attempt before the next status event', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  setup()
  let finish!: (result: TaskVerification) => void
  let cancelled = 0
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => new Promise<TaskVerification>((resolve) => { finish = resolve }),
    cancelVerification: () => { cancelled++ }
  } } } })
  t.after(watchTaskExecution())
  confirmSubmission('w', 't', { attemptId: 'two', paneId: 'p', state: 'sending' })
  applyTaskPaneStatus('p', 'idle', 'working', 'two')
  applyTaskPaneStatus('p', 'working', 'idle', 'two')
  t.mock.timers.tick(3000)
  useStore.getState().setPaneAccount('p', 'B')
  finish({ status: 'passed', results: [] })
  await Promise.resolve()
  assert.equal(current().delivery?.state, 'unknown')
  assert.equal(current().status, 'todo')
  assert.equal(cancelled, 1)
  assert.equal(current().verification, undefined)
})

test('shared tasks cannot complete with changed files, and can complete after checks rerun', async () => {
  setup()
  current().status = 'review'
  current().verification = { status: 'passed', results: [], revision: 'checked' }
  const revision = 'changed'
  const paths: string[] = []
  Object.assign(globalThis, { window: { api: { tasks: { snapshot: async (cwd: string) => { paths.push(cwd); return revision } } } } })
  await assert.rejects(completeTask('w', 't'), { message: 'Files changed after the checks passed. Run checks again.' })
  assert.equal(current().status, 'review')
  current().verification = { status: 'passed', results: [], revision: 'changed' }
  await completeTask('w', 't')
  assert.equal(current().status, 'done')
  assert.deepEqual(paths, ['.', '.'])
})

test('completion rechecks policy and rejects task changes while a snapshot is pending', async () => {
  setup()
  current().status = 'review'
  current().verification = { status: 'passed', results: [], revision: 'checked' }
  let finish!: (value: string) => void
  Object.assign(globalThis, { window: { api: { tasks: { snapshot: () => new Promise((resolve) => { finish = resolve }) } } } })
  const completing = completeTask('w', 't')
  useStore.getState().updateTask('w', 't', { checkCommands: ['new check'], verification: undefined })
  finish('checked')
  await assert.rejects(completing, /Task changed/)
  assert.equal(current().status, 'review')
  await assert.rejects(completeTask('w', 't'), /Run and pass/)
})

test('manual completion needs no snapshot, and isolated completion requires integration', async () => {
  setup()
  current().status = 'review'
  current().checkCommands = []
  Object.assign(globalThis, { window: { api: { tasks: { snapshot: async () => { throw new Error('Unexpected snapshot') } } } } })
  current().isolated = true
  await assert.rejects(completeTask('w', 't'), /Review and merge/)
  current().worktree = { path: '/checkout', repositoryPath: '.', branch: 'wsa/task-t', baseBranch: 'main', baseCommit: 'abc', mergedCommit: 'def' }
  await completeTask('w', 't')
  assert.equal(current().status, 'done')
  setup()
  current().checkCommands = []
  await completeTask('w', 't')
  assert.equal(current().status, 'done')
})

test('task stays active while checks run and preserves failed evidence for review', async () => {
  setup()
  let finish!: (value: TaskVerification) => void
  Object.assign(globalThis, { window: { api: { tasks: { verify: () => new Promise((resolve) => { finish = resolve }) } } } })
  const promise = verifyTask('w', 't')
  assert.equal(current().status, 'in_progress')
  assert.equal(current().verification?.status, 'running')
  finish({ status: 'failed', results: [{ command: 'check', exitCode: 1, output: 'error', durationMs: 10 }] })
  await promise
  assert.equal(current().status, 'review')
  assert.equal(current().verification?.results[0].output, 'error')
  assert.throws(() => useStore.getState().moveTask('w', 't', 'done'), /failed/)
})

test('resumed blocked tasks invalidate evidence without interrupting pane status', () => {
  setup()
  current().status = 'review'
  current().verification = { status: 'passed', results: [] }
  current().dependsOn = ['prerequisite']
  useStore.getState().workspaces[0].tasks.push({ ...current(), id: 'prerequisite', title: 'Prerequisite', status: 'todo', paneId: undefined, dependsOn: [] })
  assert.doesNotThrow(() => applyTaskPaneStatus('p', 'idle', 'working'))
  assert.equal(current().status, 'review')
  assert.equal(current().verification, undefined)
  assert.equal(useStore.getState().statuses.p, 'working')
})

test('startup output preserves review evidence until the pane is idle and work resumes', () => {
  setup()
  for (const previous of [undefined, 'idle'] as const) {
    current().status = 'review'
    const verification: TaskVerification = { status: 'passed', results: [] }
    current().verification = verification
    applyTaskPaneStatus('p', previous, 'starting')
    applyTaskPaneStatus('p', 'starting', 'working')
    applyTaskPaneStatus('p', 'working', 'waiting')
    applyTaskPaneStatus('p', 'waiting', 'working')
    assert.equal(current().status, 'review')
    assert.equal(current().verification, verification)
    assert.equal(useStore.getState().statuses.p, 'working')
    applyTaskPaneStatus('p', 'working', 'idle')
    assert.equal(current().status, 'review')
    assert.equal(current().verification, verification)
    applyTaskPaneStatus('p', 'idle', 'working')
    assert.equal(current().status, 'in_progress')
    assert.equal(current().verification, undefined)
  }
})

test('pane status updates even when task bookkeeping throws', () => {
  setup()
  current().status = 'review'
  const updateTask = useStore.getState().updateTask
  const report = console.error
  console.error = () => {}
  useStore.setState({ updateTask: () => { throw new Error('Bookkeeping failed') } })
  try {
    assert.doesNotThrow(() => applyTaskPaneStatus('p', 'idle', 'working'))
    assert.equal(useStore.getState().statuses.p, 'working')
  } finally { useStore.setState({ updateTask }); console.error = report }
})

test('manual return interrupts waiting and detaches the task so late status cannot restart it', () => {
  setup()
  useStore.getState().setStatus('p', 'waiting')
  const writes: [string, string][] = []
  Object.assign(globalThis, { window: { api: { pty: { write: (id: string, data: string) => writes.push([id, data]) } } } })
  returnTaskToTodo('w', 't')
  assert.deepEqual(writes, [['p', '\x03']])
  assert.equal(current().status, 'todo')
  assert.equal(current().paneId, undefined)
  assert.match(current().runError!, /stopped manually/)
  taskPaneStatus('p', 'waiting', 'working')
  assert.equal(current().status, 'todo')
})

test('return during verification cancels its own checks and discards late evidence', async () => {
  setup()
  let finish!: (value: TaskVerification) => void
  const cancelled: [string, string][] = []
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => new Promise((resolve) => { finish = resolve }),
    cancelVerification: async (cwd: string, id: string) => { cancelled.push([cwd, id]) }
  } } } })
  const promise = verifyTask('w', 't')
  returnTaskToTodo('w', 't')
  finish({ status: 'passed', results: [] })
  await promise
  assert.deepEqual(cancelled, [['.', 'w:t']])
  assert.equal(current().status, 'todo')
  assert.equal(current().verification, undefined)
})

test('programmatic tasks default to shared checkout and board defaults require Git support', () => {
  setup()
  useStore.getState().addTask('w', 'Routine result', '')
  assert.equal(useStore.getState().workspaces[0].tasks[1].isolated, false)
  assert.equal(fieldsOf().isolated, false)
  assert.equal(fieldsOf(undefined, true).isolated, true)
  assert.equal(fieldsOf(current(), true).isolated, false)
  useStore.getState().addTask('w', 'Board result', '', { isolated: true })
  assert.equal(useStore.getState().workspaces[0].tasks[2].isolated, true)
})

test('resumed agent work cancels checks and discards their outdated result', async () => {
  setup()
  let finish!: (value: TaskVerification) => void
  const cancelled: string[] = []
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => new Promise((resolve) => { finish = resolve }),
    cancelVerification: async (cwd: string) => { cancelled.push(cwd) }
  } } } })
  const promise = verifyTask('w', 't')
  taskPaneStatus('p', 'idle', 'working')
  finish({ status: 'passed', results: [] })
  await promise
  assert.deepEqual(cancelled, ['.'])
  assert.equal(current().status, 'in_progress')
  assert.equal(current().verification, undefined)
})

test('restarting the app invalidates interrupted verification', () => {
  setup()
  current().verification = { status: 'running', results: [] }
  useStore.getState().hydrate({ workspaces: useStore.getState().workspaces })
  assert.equal(current().verification?.status, 'failed')
  assert.match(current().verification?.error!, /interrupted/)
  assert.equal(current().status, 'todo')
})

test('restarting the app requires passed checks to rerun for unmerged tasks with commands', () => {
  setup()
  const verification: TaskVerification = { status: 'passed', results: [{ command: 'check', exitCode: 0, output: 'passed before restart', durationMs: 10 }], revision: 'reviewed' }
  const worktree = { path: '/checkout', branch: 'wsa/task-t', repositoryPath: '.', baseCommit: 'abc', baseBranch: 'main' }
  const workspace = useStore.getState().workspaces[0]
  workspace.tasks = [
    { ...current(), status: 'review', verification, worktree },
    { ...current(), id: 'shared', status: 'review', verification },
    { ...current(), id: 'merged', status: 'done', verification, worktree: { ...worktree, mergedCommit: 'def' } },
    { ...current(), id: 'manual', status: 'review', verification, checkCommands: [] },
    { ...current(), id: 'failed', status: 'review', verification: { ...verification, status: 'failed', error: 'Original failure' } }
  ]
  useStore.getState().hydrate({ workspaces: [workspace] })
  const tasks = useStore.getState().workspaces[0].tasks
  for (const task of tasks.slice(0, 2)) {
    assert.equal(task.status, 'review')
    assert.equal(task.verification?.status, 'failed')
    assert.equal(task.verification?.error, 'Checks must run again after an app restart.')
    assert.deepEqual(task.verification?.results, verification.results)
  }
  assert.equal(tasks[2].verification?.status, 'passed')
  assert.equal(tasks[3].verification?.status, 'passed')
  assert.equal(tasks[4].verification?.error, 'Original failure')
})

test('closing an active pane cancels its checks and leaves the checkout available for retry', async () => {
  setup()
  let finish!: (value: TaskVerification) => void
  const cancelled: string[] = []
  Object.assign(globalThis, { window: { api: { tasks: {
    verify: () => new Promise((resolve) => { finish = resolve }),
    cancelVerification: async (cwd: string) => { cancelled.push(cwd) }
  } } } })
  const off = watchTaskExecution()
  try {
    const promise = verifyTask('w', 't')
    useStore.getState().closePane('w', 'p')
    finish({ status: 'passed', results: [] })
    await promise
    assert.deepEqual(cancelled, ['.'])
    assert.equal(current().status, 'todo')
    assert.equal(current().verification, undefined)
    assert.match(current().runError!, /closed or restarted/)
  } finally { off() }
})
