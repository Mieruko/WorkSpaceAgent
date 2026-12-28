import assert from 'node:assert/strict'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import childProcess from 'node:child_process'
import { test, type TestContext } from 'node:test'
import { pendingResult, type RoutineEvent, type RoutineRun, type RoutinesSnapshot } from '@shared/features/routines'
import type { Task, Workspace } from '@shared/types'
import type { MainContext } from '../context'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function ipc(t: TestContext) {
  const app = new EventEmitter()
  const fake = {
    cli: null as string | null,
    prompt: async () => ({ prompt: 'fake' })
  }
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
  const invoke = (method: string, ...args: unknown[]) => handlers.get('routines:' + method)!(null, ...args)
  const list = () => invoke('list') as Promise<RoutinesSnapshot>
  // Load the real IPC handlers without launching Electron, detecting CLIs or starting a scheduler.
  function stub(name: string, exports: unknown): void {
    const id = require.resolve(name)
    const previous = require.cache[id]
    require.cache[id] = { id, exports, loaded: true } as NodeModule
    t.after(() => {
      if (previous) require.cache[id] = previous
      else delete require.cache[id]
    })
  }
  stub('electron', {
    powerMonitor: app,
    app: Object.assign(app, { whenReady: async () => {} }),
    Notification: { isSupported: () => false }
  })
  stub('../agents', { detectAgents: async () => ({}), resolvedAgentPath: () => fake.cli })
  stub('../env', { agentEnv: () => ({}) })
  stub('../persistence', { loadState: async () => ({ workspaces: [{ id: 'w', path: '.' }] }) })
  stub('./memory-context', { promptWithMemorySnapshot: () => fake.prompt() })
  const routines = require('./routines') as typeof import('./routines')
  const register = (ctx: MainContext) => routines.register({ ...ctx, ipc: { handle: handlers.set.bind(handlers), on: () => {} } })
  t.after(() => { delete require.cache[require.resolve('./routines')] })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  return { app, fake, register, invoke, list }
}

test('routine IPC commits choices and acknowledgements only after the file is replaced', async (t) => {
  const { fake, register, invoke, list } = ipc(t)
  const pending = { routineId: 'r', status: 'succeeded', taskAdded: false, startedAt: 1 }
  const history = Array.from({ length: 32 }, (_, i) => ({
    ...pending, startedAt: i + 10, id: String(i), taskAdded: true
  }))
  let disk = JSON.stringify({
    routines: [{ id: 'r', workspaceId: 'w', agent: 'codex', title: 'Check', name: 'Atlas' }],
    runs: [...['pending', 'dismiss', 'move', 'keep'].map((id) => ({ ...pending, id })), ...history]
  })
  const saved = (id: string): RoutineRun => JSON.parse(disk).runs.find((r: RoutineRun) => r.id === id)
  let tmp = ''
  let fail = false
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  t.mock.method(fs, 'readFileSync', () => disk)
  t.mock.method(fs.promises, 'writeFile', async (_path: string, data: string) => {
    await hold
    if (fail) throw Error('disk full')
    tmp = data
  })
  t.mock.method(fs, 'renameSync', () => { disk = tmp })
  register({ dataFile: () => 'fake', send: () => {} } as unknown as MainContext)
  await list()
  let resolved = false
  const mark = invoke('markTaskAdded', 'pending').then(() => { resolved = true })
  await tick()
  assert.equal(resolved, false)
  assert.equal((await list()).runs[0].taskAdded, false)
  assert.equal(saved('pending').taskAdded, false)
  fail = true
  release()
  await assert.rejects(mark, /disk full/)
  assert.equal((await list()).runs[0].taskAdded, false)
  await assert.rejects(invoke('resolveResult', 'dismiss', null), /disk full/)
  assert.ok(!(await list()).runs[1].dismissed)

  fail = false
  await Promise.all([
    invoke('markTaskAdded', 'pending'), invoke('resolveResult', 'move', 'other'),
    invoke('resolveResult', 'dismiss', null)
  ])
  assert.equal(saved('pending').taskAdded, true)
  assert.equal(saved('move').taskWorkspaceId, 'other')
  assert.equal(saved('dismiss').dismissed, true)
  assert.equal(saved('dismiss').reviewed, true)
  assert.equal(saved('dismiss').taskAdded, false)
  await assert.rejects(invoke('markTaskAdded', 'dismiss'))
  // A missing fake CLI records a failure and triggers the history limit.
  await invoke('runNow', 'r')
  const runs = (await list()).runs
  assert.ok(runs.some((r) => r.id === 'keep'))
  assert.ok(runs.some((r) => r.id === 'move'))
  assert.ok(!runs.some((r) => r.id === '0'))
  // A successful process is no longer live, but its final message may still be reading.
  fake.cli = 'fake'
  const child = new EventEmitter()
  t.mock.method(childProcess, 'spawn', () => child)
  t.mock.method(fs.promises, 'stat', async () => ({ isDirectory: () => true }))
  t.mock.method(fs.promises, 'unlink', async () => {})
  let finishReading!: (summary: string) => void
  t.mock.method(fs.promises, 'readFile', () => new Promise<string>((resolve) => { finishReading = resolve }))
  assert.deepEqual(await invoke('runNow', 'r'), { ok: true })
  const lastId = (await list()).runs.at(-1)!.id
  child.emit('close', 0)
  await invoke('remove', 'r')
  await tick()
  assert.equal(saved(lastId).exitCode, 0)
  assert.equal(saved(lastId).taskTitle, 'Atlas: Check')
  assert.equal(saved(lastId).taskWorkspaceId, 'w')
  finishReading('The final message')
  await tick()
  const remaining = await list()
  assert.deepEqual(remaining.routines, [])
  assert.deepEqual(remaining.runs.map((r) => r.id), ['move', 'keep', lastId])
  assert.equal(saved(lastId).taskTitle, 'Atlas: Check')
  assert.equal(saved(lastId).taskWorkspaceId, 'w')
  assert.equal(saved(lastId).summary, 'The final message')
  assert.equal(saved(lastId).status, 'succeeded')
  await invoke('markTaskAdded', lastId)
  await invoke('markTaskAdded', lastId)
  assert.equal(saved(lastId).taskAdded, true)

  // A quit during that read persists a completed exit with no final message yet.
  disk = JSON.stringify({
    routines: [],
    runs: [
      { ...pending, id: 'exited', status: 'running', exitCode: 0, output: 'fallback', taskWorkspaceId: 'w' },
      { ...pending, id: 'interrupted', status: 'running', exitCode: null }
    ]
  })
  register({ dataFile: () => 'fake', send: () => {} } as unknown as MainContext)
  const restored = await list()
  assert.deepEqual(restored.runs.map((r) => r.status), ['succeeded', 'failed'])
  assert.equal(restored.runs[0].summary, 'fallback')
  assert.equal(restored.runs[0].taskWorkspaceId, 'w')
  assert.equal(remaining.runs[1].taskWorkspaceId, 'w')
  assert.equal(remaining.runs[0].taskWorkspaceId, 'other')
})

// Load the actual renderer stores at runtime, outside the main TypeScript project.
function renderer(t: TestContext, api: ReturnType<typeof ipc>) {
  const { useStore } = require('../../renderer/src/store')
  const { startRoutinesSync } = require('../../renderer/src/features/routines/store')
  t.after(() => {
    delete require.cache[require.resolve('../../renderer/src/features/routines/store')]
    delete require.cache[require.resolve('../../renderer/src/store')]
    Reflect.deleteProperty(globalThis, 'window')
  })
  let receive: (event: RoutineEvent) => void = () => {}
  const checkpoint = t.mock.fn(async () => {})
  const routines = {
    list: api.list,
    onEvent: (cb: typeof receive) => { receive = cb },
    markTaskAdded: (id: string) => api.invoke('markTaskAdded', id)
  }
  Object.assign(globalThis, { window: { api: { routines, store: { checkpoint } } } })
  const workspaces = [{ id: 'w', name: 'Fake', path: '.', tasks: [] }]
  useStore.setState({ loaded: true, workspaces })
  return {
    startRoutinesSync,
    checkpoint,
    removeProject: () => useStore.setState({ workspaces: [] }),
    send: (event: RoutineEvent) => receive(event),
    cards: (): Task[] => useStore.getState().workspaces.flatMap((w: Workspace) => w.tasks)
  }
}

async function processFixture(t: TestContext) {
  const api = ipc(t)
  const client = renderer(t, api)
  api.fake.cli = 'fake'
  const routine = { id: 'r', workspaceId: 'w', agent: 'claude', title: 'Check', name: 'Atlas', prompt: 'check' }
  const disk = {
    json: JSON.stringify({ routines: [routine], runs: [] }),
    beforeWrite: async () => {},
    runs: (): RoutineRun[] => JSON.parse(disk.json).runs
  }
  const events: RoutineEvent[] = []
  let temp = ''
  const child = new EventEmitter()
  const spawn = t.mock.method(childProcess, 'spawn', () => child)
  t.mock.method(fs.promises, 'stat', async () => ({ isDirectory: () => true }))
  t.mock.method(fs, 'readFileSync', () => disk.json)
  t.mock.method(fs.promises, 'writeFile', async (_path: string, data: string) => {
    await disk.beforeWrite()
    temp = data
  })
  t.mock.method(fs, 'writeFileSync', (_path: string, data: string) => { temp = data })
  t.mock.method(fs, 'renameSync', () => { disk.json = temp })
  const context = {
    dataFile: () => 'fake',
    send: (_channel: string, event: RoutineEvent) => {
      const message = structuredClone(event)
      events.push(message)
      client.send(message)
    }
  } as unknown as MainContext
  api.register(context)
  await api.list()
  client.startRoutinesSync()
  await tick()
  return { ...api, disk, events, child, spawn, routine, context, client }
}

for (const present of [true, false]) {
  test('crash during success write, project present: ' + present, async (t) => {
    const { invoke, list, disk, events, child, context, register, client } = await processFixture(t)
    await invoke('runNow', 'r')
    await tick()
    assert.equal(disk.runs()[0].status, 'running')
    if (!present) client.removeProject()
    // Simulate losing the unfinished temporary file. No write completes in this process.
    let writing = false
    disk.beforeWrite = () => new Promise(() => { writing = true })
    child.emit('close', 0)
    await tick()
    assert.ok(writing)
    // Unrelated snapshots and explicit IPC reads must not leak the staged success.
    await invoke('markReviewed', { routineId: 'r' })
    const run = (await list()).runs[0]
    assert.deepEqual(client.cards(), [])
    assert.equal(client.checkpoint.mock.callCount(), 0)
    assert.equal(events.some((e) => e.type === 'snapshot' && e.snapshot.runs.some(pendingResult)), false)
    assert.equal(events.some((e) => e.type === 'finished'), false)
    assert.equal(pendingResult(run), false)
    assert.equal(pendingResult(await invoke('getRun', run.id) as RoutineRun), false)
    register(context)
    const restored = await list()
    assert.equal(restored.runs[0].status, 'failed')
    assert.ok(!restored.runs[0].taskAdded)
    assert.deepEqual(client.cards(), [])
  })
}

test('quit during a delayed success write saves the result synchronously', async (t) => {
  const { app, invoke, disk, child } = await processFixture(t)
  await invoke('runNow', 'r')
  await tick()
  let release!: () => void
  disk.beforeWrite = () => new Promise<void>((resolve) => { release = resolve })
  child.emit('close', 0)
  await tick()
  app.emit('before-quit')
  release()
  await tick()
  assert.ok(pendingResult(disk.runs()[0]))
  assert.equal(disk.runs()[0].taskTitle, 'Atlas: Check')
})

test('success write failure retries after a delay and publishes once for filing', async (t) => {
  const { invoke, list, disk, child, events, client } = await processFixture(t)
  await invoke('runNow', 'r')
  await tick()
  const errors = t.mock.method(console, 'error', () => {})
  let attempts = 0
  disk.beforeWrite = async () => { if (++attempts === 1) throw Error('disk full') }
  child.emit('close', 0)
  await tick()
  assert.equal(attempts, 1)
  assert.equal(errors.mock.callCount(), 1)
  assert.equal((await list()).runs[0].status, 'running')
  assert.ok(!events.some((e) => e.type === 'finished'))
  t.mock.timers.tick(2500)
  await tick()
  const [saved] = disk.runs()
  assert.equal(client.checkpoint.mock.callCount(), 1)
  assert.deepEqual(client.cards().map((c) => [c.source?.runId, c.status]), [[saved.id, 'review']])
  const published = events.flatMap((e) => e.type === 'snapshot' ? e.snapshot.runs.filter(pendingResult) : [])
  assert.deepEqual(published.map((r) => r.id), [saved.id])
  assert.equal(events.filter((e) => e.type === 'finished').length, 1)
  t.mock.timers.tick(200)
  await tick()
  assert.equal(disk.runs()[0].taskAdded, true)
  assert.equal(attempts, 3) // failed write, saved success, acknowledgement
})

test('removing a routine during the memory read cancels startup without a child or result', async (t) => {
  const { fake, invoke, list, disk, spawn } = await processFixture(t)
  let resume!: () => void
  fake.prompt = () => new Promise((resolve) => { resume = () => resolve({ prompt: 'fake' }) })
  const starting = invoke('runNow', 'r')
  await tick()
  await invoke('remove', 'r')
  resume()
  const result = await starting as { ok: boolean }
  assert.equal(spawn.mock.callCount(), 0)
  assert.equal(result.ok, false)
  assert.deepEqual((await list()).runs, [])
  assert.deepEqual(disk.runs(), [])
})

test('edits during startup do not change the filing project or title', async (t) => {
  const { fake, invoke, list, child, routine, disk } = await processFixture(t)
  let resume!: () => void
  fake.prompt = () => new Promise((resolve) => { resume = () => resolve({ prompt: 'fake' }) })
  const starting = invoke('runNow', 'r')
  await tick()
  await invoke('save', { ...routine, title: 'Edited', workspaceId: 'other', schedule: { kind: 'interval', hours: 1 } })
  resume()
  await starting
  const [run] = (await list()).runs
  assert.equal(run.taskWorkspaceId, 'w')
  assert.equal(run.taskTitle, 'Atlas: Check')
  child.emit('close', 0)
  await tick()
  assert.equal(disk.runs()[0].taskTitle, 'Atlas: Check')
})


test('wake, repeated wake, forward and backward clocks and reopening consume a slot once', async t => {
  const { app, register, list } = ipc(t)
  let now = new Date(2026, 8, 10, 10).getTime()
  const due = now - 3 * 86400000
  t.mock.method(Date, 'now', () => now)
  const schedule = { kind: 'daily', time: '10:00' }
  const r = { id: 'a', enabled: true, nextRunAt: due, schedule, workspaceId: 'w', agent: 'codex', name: 'A', prompt: 'x' }
  let disk = JSON.stringify({ routines: [r, { ...r, id: 'b', enabled: false }], runs: [] })
  t.mock.method(fs, 'readFileSync', () => disk)
  t.mock.method(fs.promises, 'writeFile', async (_path: string, data: string) => { disk = data })
  t.mock.method(fs, 'renameSync', () => {})
  const ctx = { dataFile: () => 'fake', send: () => {} } as unknown as MainContext
  register(ctx)
  await list()
  const wake = async () => { app.emit('resume'); app.emit('resume'); await tick() }
  await wake()
  const first = (await list()).runs
  assert.equal(first.length, 1)
  assert.equal(first[0].trigger, 'catch-up')
  assert.equal(first[0].scheduledFor, due)
  assert.match(first[0].summary, /install|PATH/)
  now -= 86400000
  await wake()
  now += 86400000
  await wake()
  assert.equal((await list()).runs.length, 1)
  now += 86400000
  await wake()
  assert.equal((await list()).runs.length, 2)
  register(ctx)
  await list()
  await wake()
  assert.equal((await list()).runs.length, 2)
})

test('failed CLI output gives account-specific next steps', async t => {
  const { fake, invoke, list, register } = ipc(t)
  fake.cli = 'fake'
  t.mock.method(fs, 'readFileSync', () => JSON.stringify({ routines: [{ id: 'r', workspaceId: 'w', name: 'A', agent: 'codex', prompt: 'Check' }] }))
  t.mock.method(fs.promises, 'writeFile', async () => {})
  t.mock.method(fs, 'renameSync', () => {})
  t.mock.method(fs.promises, 'stat', async () => ({ isDirectory: () => true }))
  t.mock.method(fs.promises, 'unlink', async () => {})
  register({ dataFile: () => 'fake', send: () => {} } as unknown as MainContext)
  for (const [msg, hint] of [['Error: signed out', /sign in/i], ['Usage limit reached', /reset/i]] as const) {
    const child = Object.assign(new EventEmitter(), { stderr: Object.assign(new EventEmitter(), { setEncoding() {} }) })
    t.mock.method(childProcess, 'spawn', () => child)
    assert.deepEqual(await invoke('runNow', 'r'), { ok: true })
    child.stderr.emit('data', msg)
    child.emit('close', 1)
    assert.match((await list()).runs.at(-1)!.summary, hint)
  }
})

test('changing local time zone while running reinterprets the date once and skips overlapping slots', async t => {
  const previous = process.env.TZ
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  process.env.TZ = 'Etc/UTC'
  let now = Date.parse('2026-06-03T08:00Z')
  t.mock.method(Date, 'now', () => now)
  const { app, invoke, list, spawn, child } = await processFixture(t)
  await invoke('save', { workspaceId: 'w', name: 'Zone', title: '', agent: 'claude', prompt: 'Check',
    enabled: true, schedule: { kind: 'daily', time: '10:00' } })
  const zone = async () => (await list()).routines.find(r => r.name === 'Zone')!
  assert.equal((await zone()).nextRunAt, Date.parse('2026-06-03T10:00Z'))
  process.env.TZ = 'Asia/Bangkok'
  app.emit('resume')
  app.emit('resume')
  await tick()
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal((await list()).runs[0].scheduledFor, Date.parse('2026-06-03T03:00Z'))
  assert.equal((await zone()).nextRunAt, Date.parse('2026-06-04T03:00Z'))
  now += 86400000
  app.emit('resume')
  await tick()
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal((await zone()).nextRunAt, Date.parse('2026-06-05T03:00Z'))
  child.emit('close', 0)
  await tick()
})

for (const action of ['rename', 'pause', 'pause then enable'] as const) {
  test(action + ' while preparing catch-up preserves exactly the valid slot', async t => {
    let now = Date.parse('2026-04-02T12:00Z')
    t.mock.method(Date, 'now', () => now)
    const { app, fake, invoke, list, spawn, child, routine } = await processFixture(t)
    const draft = { ...routine, enabled: true, schedule: { kind: 'interval', hours: 1 } }
    await invoke('save', draft)
    const due = (await list()).routines[0].nextRunAt
    let release!: () => void
    fake.prompt = () => new Promise(resolve => { release = () => resolve({ prompt: 'fake' }) })
    now += 86400000
    app.emit('resume')
    await tick()
    if (action === 'rename') await invoke('save', structuredClone({ ...draft, name: 'New name' }))
    else {
      await invoke('setEnabled', routine.id, false)
      if (action === 'pause then enable') await invoke('setEnabled', routine.id, true)
    }
    release()
    await tick()
    app.emit('resume')
    await tick()
    assert.equal(spawn.mock.callCount(), action === 'rename' ? 1 : 0)
    if (action === 'rename') {
      assert.equal((await list()).runs[0].scheduledFor, due)
      child.emit('close', 0)
      await tick()
    }
  })
}

test('an interval counts from a manual start, and a start that failed leaves the next slot alone', async t => {
  let now = Date.parse('2026-04-02T12:00Z')
  t.mock.method(Date, 'now', () => now)
  const { fake, invoke, list, spawn, child, routine } = await processFixture(t)
  await invoke('save', { ...routine, enabled: true, schedule: { kind: 'interval', hours: 4 } })
  const due = now + 4 * 3600000
  now += 3600000
  fake.prompt = async () => { throw Error('memory unreadable') }
  assert.equal(((await invoke('runNow', routine.id)) as { ok: boolean }).ok, false)
  assert.equal((await list()).routines[0].nextRunAt, due)
  fake.prompt = async () => ({ prompt: 'fake' })
  spawn.mock.mockImplementationOnce(() => { throw Error('spawn failed') })
  assert.equal(((await invoke('runNow', routine.id)) as { ok: boolean }).ok, false)
  assert.equal((await list()).routines[0].nextRunAt, due)
  assert.deepEqual(await invoke('runNow', routine.id), { ok: true })
  assert.equal((await list()).routines[0].nextRunAt, now + 4 * 3600000)
  child.emit('close', 0)
  await tick()
})
