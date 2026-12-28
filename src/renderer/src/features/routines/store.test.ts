import assert from 'node:assert/strict'
import { before, beforeEach, test } from 'node:test'
import type { Routine, RoutineEvent, RoutineRun, RoutinesSnapshot } from '@shared/features/routines'
import type { Workspace } from '@shared/types'
import { useStore } from '../../store'
import { resolveResult, selectUnresolvedResults, startRoutinesSync, useRoutines } from './store'

const routine: Routine = {
  id: 'r', workspaceId: 'w', name: 'Atlas', title: 'Check', cwd: '.', color: 'idle', agent: 'codex',
  prompt: 'check', schedule: { kind: 'interval', hours: 1 }, allowEdits: false, enabled: false,
  createdAt: 1, nextRunAt: null
}
const workspace = (id = 'w'): Workspace => ({
  id, name: 'same', path: '.', panes: [], tasks: [], layout: null, autoArrange: true
})
const run = (id: string): RoutineRun => ({
  id, routineId: 'r', status: 'succeeded', summary: id, startedAt: 10, finishedAt: 20, trigger: 'manual',
  exitCode: 0, output: '', outputBytes: 0, taskAdded: false, reviewed: false
})
const snapshot = (...runs: RoutineRun[]): RoutinesSnapshot => ({
  routines: [routine], runs, availability: { codex: true, claude: false, antigravity: false }
})
let event: (e: RoutineEvent) => void
const emit = (...runs: RoutineRun[]): void => event({ type: 'snapshot', snapshot: snapshot(...runs) })
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const cards = () => useStore.getState().workspaces.flatMap((w) => w.tasks)
const issues = () => {
  const { workspaces, filedRuns } = useStore.getState()
  return selectUnresolvedResults(useRoutines.getState(), workspaces, filedRuns)
}
const log: string[] = []
let fail: 'checkpoint' | 'mark' | 'choice' | undefined
let dirty = false
const api = {
  routines: {
    list: async () => snapshot(),
    onEvent: (cb: typeof event) => { event = cb },
    markTaskAdded: async (id: string) => {
      log.push('mark ' + id)
      if (fail === 'mark') throw Error('routines.json')
    },
    resolveResult: async (id: string, workspaceId: string | null) => {
      log.push('choose ' + id + ' ' + workspaceId)
      if (fail === 'choice') throw Error('routines.json')
    }
  },
  store: {
    save: () => { dirty = true },
    checkpoint: async () => {
      log.push(dirty ? 'write' : 'checkpoint')
      dirty = false
      if (fail === 'checkpoint') throw Error('state.json')
    }
  }
}

before(async () => {
  Object.assign(globalThis, { window: { api } })
  startRoutinesSync()
  useStore.subscribe((s, prev) => {
    if (s.workspaces !== prev.workspaces || s.filedRuns !== prev.filedRuns) queueMicrotask(api.store.save)
  })
  await tick()
})
beforeEach(async () => {
  emit()
  useStore.getState().hydrate({ workspaces: [workspace()] })
  await tick()
  dirty = false
  fail = undefined
  log.length = 0
})

test('same title, repeated snapshots and deletion after acknowledgement', async () => {
  const a = run('a'), b = run('b')
  emit(a, b)
  emit(a, b)
  await tick()
  assert.deepEqual(cards().map((c) => [c.title, c.status, c.description, c.source]), ['a', 'b'].map((id) =>
    ['Atlas: Check', 'review', id, { kind: 'routine', routineId: 'r', runId: id }]))
  assert.equal(log[0], 'write')
  assert.deepEqual(log.filter((s) => s.startsWith('mark')), ['mark a', 'mark b'])
  useStore.getState().deleteTask('w', cards()[0].id)
  emit(a, b)
  await tick()
  assert.equal(cards().length, 1)
  assert.ok(useRoutines.getState().runs.every((r) => r.taskAdded))
})

test('same workspace name is insufficient, returning id reconciles without a new snapshot', async () => {
  useStore.setState({ workspaces: [workspace('other')] })
  emit(run('missing'))
  await tick()
  assert.deepEqual(log, [])
  assert.deepEqual(issues().map((i) => [i.id, i.timestamp, i.reason]), [['missing', 20, 'missing-workspace']])
  useStore.setState({ workspaces: [workspace('other'), workspace()] })
  await tick()
  assert.deepEqual(useStore.getState().workspaces.map((w) => w.tasks.length), [0, 1])
  assert.equal(log.at(-1), 'mark missing')
  assert.deepEqual(issues(), [])
})

for (const step of ['checkpoint', 'mark'] as const) {
  test('retry after failure at ' + step + ' reuses card and saves before ack', async () => {
    fail = step
    const r = run(step)
    emit(r)
    await tick()
    assert.deepEqual(log, step === 'checkpoint' ? ['write'] : ['write', 'mark mark'])
    assert.equal(useRoutines.getState().runs[0].taskAdded, false)
    assert.equal(issues()[0].reason, 'filing-failed')
    const card = cards()[0]
    fail = undefined
    emit(r)
    await tick()
    assert.deepEqual(cards(), [card])
    if (step === 'checkpoint') assert.equal(log.at(-2), 'write')
    assert.equal(log.at(-1), 'mark ' + step)
    assert.equal(useRoutines.getState().runs[0].taskAdded, true)
    assert.deepEqual(issues(), [])
  })
}

test('restart after checkpoint finds a renamed or completed card in another workspace', async () => {
  const other = workspace('other')
  other.tasks.push({
    id: 'saved', title: 'edited', status: 'done', description: '', createdAt: 1, updatedAt: 2,
    source: { kind: 'routine', routineId: 'r', runId: 'restart' }
  })
  useStore.setState({ loaded: false, workspaces: [] })
  emit(run('restart'), { ...run('older'), taskAdded: true }, { ...run('handled'), dismissed: true })
  await tick()
  assert.equal(log.length, 0)
  useStore.getState().hydrate({ workspaces: [workspace(), other] })
  await tick()
  assert.deepEqual(cards(), other.tasks)
  assert.deepEqual(log.filter((s) => s.startsWith('mark')), ['mark restart'])
})

test('persist the explicit project or dismissal before acting, including a failed choice', async () => {
  useStore.setState({ workspaces: [workspace('other')] })
  const a = run('move'), b = run('dismiss')
  emit(a, b)
  fail = 'choice'
  await resolveResult(a.id, 'other')
  assert.deepEqual(cards(), [])
  assert.equal(issues().length, 2)
  fail = undefined
  await resolveResult(a.id, 'other')
  await resolveResult(b.id, null)
  await tick()
  assert.deepEqual(cards().map((c) => c.source?.runId), ['move'])
  assert.ok(log.indexOf('choose move other') < log.indexOf('mark move'))
  assert.ok(log.includes('choose dismiss null'))
  assert.equal(useRoutines.getState().runs[1].dismissed, true)
  emit(a, b)
  useStore.setState({ workspaces: [...useStore.getState().workspaces, workspace()] })
  await tick()
  assert.equal(cards().length, 1)
  assert.deepEqual(issues(), [])
})

test('restart with persisted project choice overrides returned original project', async () => {
  useStore.setState({ workspaces: [workspace(), workspace('other')] })
  emit({ ...run('chosen'), taskWorkspaceId: 'other' })
  await tick()
  assert.deepEqual(useStore.getState().workspaces.map((w) => w.tasks.length), [0, 1])
})

test('deleting a card while its acknowledgement needs retry never recreates or dismisses it', async () => {
  fail = 'mark'
  const r = run('removed')
  emit(r)
  await tick()
  useStore.getState().deleteTask('w', cards()[0].id)
  await tick()
  fail = undefined
  emit(r)
  await tick()
  assert.deepEqual(cards(), [])
  assert.ok(!log.some((s) => s.startsWith('choose')))
  assert.equal(useRoutines.getState().runs[0].taskAdded, true)
  assert.deepEqual(useStore.getState().filedRuns, [])
})

test('orphaned results remain actionable and use their retained title', async () => {
  const r = { ...run('orphan'), taskTitle: 'Former job', taskWorkspaceId: 'gone' }
  event({ type: 'snapshot', snapshot: { ...snapshot(r), routines: [] } })
  assert.equal(issues()[0].title, 'Former job')
  await resolveResult(r.id, 'w')
  await tick()
  assert.equal(cards()[0].title, 'Former job')
  assert.deepEqual(issues(), [])
})

test('the saved card is never acknowledged while checkpoint is pending', async (t) => {
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  t.mock.method(api.store, 'checkpoint', () => hold)
  const r = run('deferred')
  emit(r)
  await tick()
  emit(r)
  await tick()
  assert.equal(cards().length, 1)
  assert.equal(log.length, 0)
  assert.equal(useRoutines.getState().runs[0].taskAdded, false)
  release()
  await tick()
  assert.deepEqual(log, ['mark deferred'])
})

test('retry succeeds without a fresh snapshot or workspace edit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  fail = 'checkpoint'
  emit(run('auto'))
  await tick()
  fail = undefined
  t.mock.timers.tick(5000)
  await tick()
  assert.deepEqual(log, ['write', 'write', 'mark auto'])
  assert.equal(cards().length, 1)
})

test('card and receipt are one observable change, cleared only after acknowledgement', async (t) => {
  const changes: string[][] = []
  t.after(useStore.subscribe((s) => {
    changes.push([...s.workspaces.flatMap((w) => w.tasks.map((task) => task.id)), ...(s.filedRuns ?? [])])
  }))
  let release!: () => void
  t.mock.method(api.routines, 'markTaskAdded', () => new Promise<void>((resolve) => { release = resolve }))
  emit(run('atomic'))
  await tick()
  const id = cards()[0].id
  assert.deepEqual(changes, [[id, 'atomic']])
  assert.equal(useRoutines.getState().runs[0].taskAdded, false)
  release()
  await tick()
  assert.deepEqual(changes, [[id, 'atomic'], [id]])
})

test('crash before the first state.json write loses both the edit and the receipt', async () => {
  const r = run('unsaved')
  fail = 'checkpoint'
  emit(r)
  useStore.getState().deleteTask('w', cards()[0].id)
  await tick()
  assert.ok(!log.some((entry) => entry.startsWith('mark') || entry.startsWith('choose')))
  useStore.setState({ loaded: false })
  useRoutines.setState({ runs: [], filingErrors: {} })
  fail = undefined
  useStore.getState().hydrate({ workspaces: [workspace()] })
  emit(r)
  await tick()
  assert.deepEqual(cards().map((c) => c.source?.runId), [r.id])
  assert.equal(log.at(-1), 'mark unsaved')
})

for (const action of ['keep', 'delete', 'remove project'] as const) {
  test('crash after state.json, before acknowledgement, then restart: ' + action, async () => {
    const r = run('crash')
    fail = 'mark'
    emit(r)
    await tick()
    const card = cards()[0]
    if (action === 'delete') useStore.getState().deleteTask('w', card.id)
    if (action === 'remove project') {
      useStore.getState().removeWorkspace('w')
      await tick()
      assert.equal(issues()[0].reason, 'filing-failed')
      await resolveResult(r.id, null)
      assert.ok(!log.some((entry) => entry.startsWith('choose')))
    }
    await tick()
    // Only state.json and the original unacknowledged routines.json survive.
    const { workspaces, filedRuns } = useStore.getState()
    const saved = structuredClone({ workspaces, filedRuns })
    useStore.setState({ loaded: false, workspaces: [], filedRuns: [] })
    useRoutines.setState({ runs: [], filingErrors: {} })
    fail = undefined
    log.length = 0
    emit(r)
    useStore.getState().hydrate(saved)
    await tick()
    if (action === 'remove project') useStore.setState({ workspaces: [workspace()] })
    await tick()
    assert.deepEqual(cards(), action === 'keep' ? [card] : [])
    assert.deepEqual(saved.filedRuns, ['crash'])
    assert.deepEqual(useStore.getState().filedRuns, [])
    assert.deepEqual(log.filter((s) => s.startsWith('mark')), ['mark crash'])
    assert.deepEqual(issues(), [])
  })
}

test('restart after acknowledgement before receipt cleanup replays only the acknowledgement', async () => {
  useStore.getState().hydrate({ workspaces: [workspace()], filedRuns: ['ack'] })
  emit({ ...run('ack'), taskAdded: true }, { ...run('legacy'), taskAdded: true })
  await tick()
  assert.deepEqual(cards(), [])
  assert.deepEqual(log.filter((s) => s.startsWith('mark')), ['mark ack'])
  assert.deepEqual(useStore.getState().filedRuns, [])
})

for (const failure of [false, true]) {
  test('project removed and restored during checkpoint, first write fails: ' + failure, async (t) => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })
    t.mock.method(api.store, 'checkpoint', async () => {
      await hold
      if (failure) throw Error('state.json')
    }, { times: 1 })
    emit(run('during-save'))
    await tick()
    assert.equal(cards().length, 1)
    useStore.getState().removeWorkspace('w')
    useStore.setState({ workspaces: [workspace()] })
    release()
    await tick()
    assert.deepEqual(cards(), [])
    assert.equal(log.at(-1), 'mark during-save')
    assert.equal(useRoutines.getState().runs[0].taskAdded, true)
    assert.deepEqual(issues(), [])
  })
}

test('removing a project before the save microtask keeps its receipt and never refiles', async () => {
  emit(run('early-remove'))
  useStore.getState().removeWorkspace('w')
  await tick()
  assert.deepEqual(log, ['write', 'mark early-remove'])
  useStore.setState({ workspaces: [workspace()] })
  await tick()
  assert.deepEqual(cards(), [])
  assert.deepEqual(issues(), [])
})
