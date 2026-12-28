import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openQuestions, type Swarm, type SwarmEvent, type SwarmMemberState, type SwarmMessage, type SwarmSnapshot, type SwarmTask } from '@shared/features/swarm'
import { useStore } from '../../store'
import { stopSwarm, useSwarms } from './store'

test('board and grids share one live connection and preserve member events over a loading snapshot', async () => {
  useSwarms.setState({ swarms: [], members: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  let resolve!: (snapshot: SwarmSnapshot) => void
  let subscribed = 0
  let unsubscribed = 0
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; subscribed++; return () => { unsubscribed++ } },
    list: () => new Promise<SwarmSnapshot>((done) => { resolve = done })
  } } } })
  const closeGrid = useSwarms.getState().connect()
  const closeBoard = useSwarms.getState().connect()
  try {
    assert.equal(subscribed, 1)
    const state: SwarmMemberState = { swarmId: 's', paneId: 'p', name: 'Lead', activity: 'working', pending: 2, current: { from: 'user', text: 'Fix swarm' } }
    emit({ type: 'member', state })
    resolve({ swarms: [], members: [{ ...state, activity: 'idle', pending: 0, current: undefined }], messages: [] })
    await Promise.resolve()
    assert.deepEqual(useSwarms.getState().members, [state])
    closeBoard()
    closeBoard() // Cleanup is safe if a view releases twice.
    assert.equal(unsubscribed, 0)
    emit({ type: 'member', state: { ...state, activity: 'left', pending: 0, current: undefined } })
    assert.equal(useSwarms.getState().members[0].activity, 'left')
  } finally {
    closeBoard()
    closeGrid()
  }
  assert.equal(unsubscribed, 1)
})

const swarmFixture = (status: Swarm['status']): Swarm => ({
  id: 's', workspaceId: 'w', root: '.', mission: 'Fix swarm', status, boardSlug: 'swarm-s', createdAt: 0,
  members: [{ paneId: 'p', name: 'Lead', role: 'coordinator', agent: 'codex' }]
})

test('late task/quality events cannot overwrite a newer Lead decision in the UI', async () => {
  useSwarms.setState({ swarms: [], members: [], tasks: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => undefined },
    list: async () => ({ swarms: [], members: [], messages: [], tasks: [] })
  } } } })
  const close = useSwarms.getState().connect()
  try {
    await Promise.resolve()
    const task: SwarmTask = { id: 't', swarmId: 's', title: 'Save', spec: 'Save state', acceptance: ['saved'], files: [], checks: [], dependsOn: [],
      agent: 'codex', status: 'done', version: 20, createdBy: 'Lead', createdAt: 1, updatedAt: 10, attempts: 1,
      accepted: { by: 'Lead', at: 10, revision: 'r', integratedRevision: 'r', evidence: [{ criterion: 'saved', evidence: 'save/resume verified' }], limitations: [] } }
    emit({ type: 'task', task })
    emit({ type: 'task', task: { ...task, status: 'failed', accepted: undefined, version: 19 } })
    assert.equal(useSwarms.getState().tasks[0].status, 'done')
    const swarm: Swarm = { ...swarmFixture('running'), quality: { version: 3, criteria: [], reason: 'Need more verification', by: 'Lead', at: 10, status: 'stale' } }
    emit({ type: 'swarm', swarm })
    emit({ type: 'swarm', swarm: { ...swarm, quality: { ...swarm.quality!, version: 2, status: 'complete' } } })
    assert.equal(useSwarms.getState().swarms[0].quality?.status, 'stale')
  } finally { close() }
})

const reservePane = (): void => {
  useStore.setState({ workspaces: [{ id: 'w', name: 'Project', path: '.', layout: null, autoArrange: true, tasks: [],
    panes: [{ id: 'p', agent: 'codex', swarmId: 'temporary-launch-id', label: 'Lead', role: 'coordinator' }]
  }] })
}

test('stop and remove release the task reservation without restarting or renaming the terminal', async () => {
  reservePane()
  useSwarms.setState({ swarms: [], members: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
    list: async () => ({ swarms: [swarmFixture('running')], members: [], messages: [] })
  } } } })
  const close = useSwarms.getState().connect()
  try {
    await Promise.resolve()
    assert.equal(useStore.getState().workspaces[0].panes[0].swarmId, 'temporary-launch-id')
    emit({ type: 'swarm', swarm: swarmFixture('stopped') })
    assert.deepEqual(useStore.getState().workspaces[0].panes[0], { id: 'p', agent: 'codex', swarmId: undefined, label: 'Lead', role: 'coordinator' })
    reservePane() // An older saved pane may still carry a reservation at removal.
    emit({ type: 'removed', swarmId: 's' })
    assert.equal(useStore.getState().workspaces[0].panes[0].swarmId, undefined)
  } finally { close() }
})

test('stopped snapshots release saved reservations but cannot release a pane adopted by a new running swarm', async () => {
  reservePane()
  useSwarms.setState({ swarms: [], members: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  let resolve!: (snapshot: SwarmSnapshot) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
    list: () => new Promise<SwarmSnapshot>((done) => { resolve = done })
  } } } })
  const close = useSwarms.getState().connect()
  try {
    resolve({ swarms: [swarmFixture('stopped')], members: [], messages: [] })
    await Promise.resolve()
    assert.equal(useStore.getState().workspaces[0].panes[0].swarmId, undefined)
    reservePane()
    emit({ type: 'swarm', swarm: { ...swarmFixture('running'), id: 'new-swarm' } })
    emit({ type: 'removed', swarmId: 's' })
    assert.equal(useStore.getState().workspaces[0].panes[0].swarmId, 'temporary-launch-id')
  } finally { close() }
})

test('a reconnect refreshes stale member state and a removed swarm cannot return from an in-flight snapshot', async () => {
  const state: SwarmMemberState = { swarmId: 's', paneId: 'p', name: 'Lead', activity: 'working', pending: 1 }
  useSwarms.setState({ swarms: [], members: [state], messages: [], ready: true })
  let emit!: (event: SwarmEvent) => void
  let resolve!: (snapshot: SwarmSnapshot) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
    list: () => new Promise<SwarmSnapshot>((done) => { resolve = done })
  } } } })
  const close = useSwarms.getState().connect()
  try {
    resolve({ swarms: [], members: [{ ...state, activity: 'left', pending: 0 }], messages: [] })
    await Promise.resolve()
    assert.equal(useSwarms.getState().members[0].activity, 'left')
  } finally { close() }

  const closeAgain = useSwarms.getState().connect()
  try {
    emit({ type: 'removed', swarmId: 's' })
    resolve({ swarms: [], members: [state], messages: [] })
    await Promise.resolve()
    assert.deepEqual(useSwarms.getState().members, [])
  } finally { closeAgain() }
})

test('joined updates change the window once and leave the other rows alone', async () => {
  const message = (id: string, text: string): SwarmMessage => ({ id, swarmId: 's', from: 'Atlas', to: 'Lead', text, at: Number(id), delivered: false })
  const state = (paneId: string, pending: number): SwarmMemberState => ({ swarmId: 's', paneId, name: paneId, activity: 'idle', pending })
  useSwarms.setState({ swarms: [], members: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  let resolve!: (snapshot: SwarmSnapshot) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
    list: () => new Promise<SwarmSnapshot>((done) => { resolve = done })
  } } } })
  const close = useSwarms.getState().connect()
  const old = Array.from({ length: 1000 }, (_, i) => message(String(i), 'queued'))
  // Updates that arrive while the first snapshot loads still win over it.
  emit({ type: 'updates', messages: [message('3', 'early')], members: [state('p', 9)] })
  resolve({ swarms: [], members: [state('p', 1), state('q', 1)], messages: old })
  await Promise.resolve()
  assert.equal(useSwarms.getState().messages.find((m) => m.id === '3')?.text, 'early')
  assert.equal(useSwarms.getState().members.find((m) => m.paneId === 'p')?.pending, 9)

  let changes = 0
  const off = useSwarms.subscribe(() => { changes++ })
  emit({ type: 'updates', messages: [message('5', 'sent'), message('1000', 'new'), message('1001', 'new')], members: [state('p', 0)] })
  off()
  close()
  const { messages, members } = useSwarms.getState()
  assert.equal(changes, 1)
  assert.equal(messages.length, 1002)
  assert.deepEqual(messages.slice(-2).map((m) => m.id), ['1000', '1001'])
  assert.equal(messages[5].text, 'sent')
  assert.equal(messages[6], old[6])
  assert.deepEqual(members.map((m) => [m.paneId, m.pending]).sort(), [['p', 0], ['q', 1]])
})

test('messages of one moment keep the order of the hub, whichever of them changed while the snapshot loaded', async () => {
  const message = (seq: number, from: string, to: string, text: string): SwarmMessage => ({ id: 'm' + seq, seq, swarmId: 's', from, to, text, at: 12345, delivered: true })
  const all = [message(1, 'user', 'Lead', 'check status'), message(2, 'Lead', 'user', 'QUESTION: proceed?')]
  useSwarms.setState({ swarms: [], members: [], messages: [], ready: false })
  let emit!: (event: SwarmEvent) => void
  let resolve!: (snapshot: SwarmSnapshot) => void
  Object.assign(globalThis, { window: { api: { swarm: {
    onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
    list: () => new Promise<SwarmSnapshot>((done) => { resolve = done })
  } } } })
  const close = useSwarms.getState().connect()
  emit({ type: 'updates', messages: [{ ...all[0], status: 'delivered' }], members: [] })
  resolve({ swarms: [], members: [], messages: all })
  await Promise.resolve()
  close()
  assert.deepEqual(useSwarms.getState().messages.map((m) => m.seq), [1, 2])
  assert.equal(openQuestions(useSwarms.getState().messages, 's').length, 1)
})

test('a late Stop failure cannot revive an unsaved flag cleared by another write or leak into a different room', async () => {
  const team: Swarm = { id: 'alpha', workspaceId: 'w', mission: 'Test', boardSlug: 'board', root: '.', members: [],
    createdAt: 1, status: 'stopped', unsaved: { at: 2, text: 'Disk full' } }
  const other = { ...team, id: 'beta' }
  useSwarms.setState({ swarms: [team, other] })
  let fail!: () => void
  let calls = 0
  Object.assign(globalThis, { window: { api: { swarm: {
    stop: () => new Promise(resolve => {
      calls++
      fail = () => resolve({ saved: false, reason: 'Old failure' })
    })
  } } } })
  const retry = stopSwarm(team)
  assert.equal(stopSwarm(team), retry)
  const saved = { ...team, unsaved: undefined }
  useSwarms.setState({ swarms: [saved, other] })
  fail()
  await retry
  assert.equal(calls, 1)
  assert.deepEqual(useSwarms.getState().swarms, [saved, other])
})

for (const first of ['old', 'new']) {
  for (const path of ['batch', 'snapshot']) test(path + ' keeps both owners of a reused pane, ' + first + ' first', async () => {
    useSwarms.setState({ swarms: [], members: [], ready: false })
    let emit!: (event: SwarmEvent) => void
    let resolve!: (snapshot: SwarmSnapshot) => void
    Object.assign(globalThis, { window: { api: { swarm: {
      onEvent: (cb: typeof emit) => { emit = cb; return () => {} },
      list: () => new Promise<SwarmSnapshot>(done => { resolve = done })
    } } } })
    const close = useSwarms.getState().connect()
    try {
      const old: SwarmMemberState = { swarmId: 'old', paneId: 'p', name: 'Captain', activity: 'left', pending: 0 }
      const current: SwarmMemberState = { ...old, swarmId: 'new', name: 'Nova', activity: 'idle',
        mission: { stage: 'pasted', at: 2, text: 'Waiting for confirmation.' } }
      const [a, b] = first === 'old' ? [old, current] : [current, old]
      if (path === 'batch') emit({ type: 'updates', messages: [], members: [a, b] })
      else emit({ type: 'member', state: a })
      resolve({ swarms: [], members: path === 'batch' ? [] : [b, { ...a, pending: 99 }], messages: [] })
      await Promise.resolve()
      const rows = () => Object.fromEntries(useSwarms.getState().members.map(m => [m.swarmId, m]))
      assert.deepEqual(rows(), { old, new: current })
      emit({ type: 'member', state: { ...old, pending: 1 } })
      assert.deepEqual(rows(), { old: { ...old, pending: 1 }, new: current })
    } finally {
      close()
    }
  })
}
