import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_QUOTA_SETTINGS, type CodexAccountQuota } from '@shared/features/quota'
import { MAX_PANES, type Task, type Workspace } from '@shared/types'
import { useStore } from '../../store'
import { planFor, useDispatch } from './dispatch'
import { useQuota, agentInputs, effective, type QuotaState } from './store'
import { dispatchReservations, explainQuota, selectNotableLimits } from './limits'
import { summary } from './format'
import { computeShares } from './allocate'
import { recordSamples } from './forecast'

const workspace = { id: 'w', name: 'test', path: '.', layout: null, autoArrange: true }
// An exclusion describes a decision about actual work. With no cards only
// meter readings and independent limit events remain.
const next: Task = { id: 'next', title: '', description: '', createdAt: 0, updatedAt: 0, status: 'todo' }
const oneCard = { tasks: [next], planned: new Map([[next.id, 'a']]) }
const otherProvider = { tasks: [next], providers: new Map([[next.id, 'claude' as const]]) }
const now = Date.UTC(2026, 11, 26)
const minute = 60_000
const reset = now + 60 * minute
function account(id: string, usedPercent: number): CodexAccountQuota {
  return { agent: 'codex', account: { id, label: 'Profile ' + id }, fiveHour: null,
    weekly: { usedPercent, resetsAt: reset }, observedAt: now - minute, source: 'codex-live', stale: false, rejected: false }
}
function state(a = account('a', 100), b = account('b', 91)): QuotaState {
  return {
    ...useQuota.getInitialState(),
    availability: { claude: true, codex: true, antigravity: true, cursor: false, 'gemini-cli': false, copilot: false, aider: false, shell: true },
    settings: { ...DEFAULT_QUOTA_SETTINGS, reservePercent: 10 },
    readings: { codex: a, codexAccounts: [a, b], claude: { ...a, agent: 'claude', account: undefined,
      source: 'unknown', observedAt: null, rejected: false, weekly: null } }
  }
}
test('account explanations identify the limiting window, local reset and actual source', () => {
  const s = state()
  const { accounts } = explainQuota(s, now, otherProvider)
  const detail = accounts.find((a) => a.accountId === 'b')!.exclusion!
  assert.match(detail, /under the 10% reserve/i)
  assert.match(detail, /weekly/i)
  assert.ok(detail.includes(new Date(reset).toLocaleString()))
  assert.match(detail, /from Codex account · 1m ago/)
  assert.match(explainQuota(state({ ...account('a', 10), stale: true }), now, otherProvider).accounts
    .find((a) => a.accountId === 'a')!.exclusion!, /last known.*reserve/i)
  assert.match(accounts.find((a) => a.agent === 'claude')!.exclusion!, /usage unknown.*reset unknown.*freshness unknown/i)
})
test('excluded windows agree with the meter and never claim free quota after reset', () => {
  const s = state(account('a', 100))
  s.settings.included = { ...s.settings.included, codex: false }
  for (const at of [reset - 1, reset, reset + 1]) {
    const used = effective(s, 'codex', at, null).weeklyUsed
    const facts = explainQuota(s, at, otherProvider)
    const detail = facts.accounts.find((a) => a.accountId === 'a')!.exclusion!
    assert.equal(used, at < reset ? 100 : null)
    assert.ok(detail.includes(at < reset ? 'Weekly · 0% left' : 'Weekly · not read since reset'), detail)
    assert.equal(facts.limits.some((l) => l.accountId === 'a'), at < reset)
  }
})
test('a stale Claude window after restart is waiting for a reading, not a provider rejection', () => {
  const s = state()
  s.readings!.claude = { ...s.readings!.claude, source: 'claude-usage', observedAt: now, stale: true,
    fiveHour: { usedPercent: 100, resetsAt: reset }, error: 'offline' }
  const facts = explainQuota(s, reset, oneCard)
  assert.equal(facts.limits.some((l) => l.agent === 'claude'), false)
  const exclusion = facts.accounts.find((a) => a.agent === 'claude')!.exclusion!
  assert.match(exclusion, /not read since reset/)
  assert.doesNotMatch(exclusion, /rejected|limit hit|100% left/i)
})
test('a receipt retains the planned Codex id after that profile is removed', () => {
  const task: Task = { ...next, status: 'in_progress', delivery: {
    attemptId: 'rerouted', state: 'running', accountId: 'a', paneId: 'closed'
  } }
  const removed = '01234567-1234-4567-8901-abcdef123456'
  const { assignments, routes } = explainQuota(state(), now, {
    tasks: [task], planned: new Map([[task.id, removed]])
  })
  assert.equal(assignments.get(task.id)?.plannedAccountId, removed)
  assert.deepEqual(routes.get(task.id), ['Default account · Profile a',
    'Planned account · 01234567 (removed account)', 'Sent to · Profile a'])
})
test('card receipts survive a closed pane, unknown sends are never labelled received', () => {
  const s = state()
  const task = (status: Task['delivery'] & object): Task => ({
    id: status.attemptId, status: 'in_progress', title: 'card', description: '', createdAt: 0, updatedAt: 0, delivery: status
  })
  const receipt = { attemptId: 'sent', state: 'submitted', accountId: 'c', paneId: 'gone' } as const
  const tasks = [task(receipt), task({ ...receipt, attemptId: 'maybe', state: 'unknown' }),
    task({ ...receipt, attemptId: 'same', accountId: 'a' }), task({ ...receipt, attemptId: 'fail', state: 'failed' })]
  const { routes } = explainQuota(s, now, { tasks, planned: new Map([['sent', 'b']]),
    profiles: [{ agent: 'codex', id: 'c', label: 'Profile c' }] })
  assert.deepEqual(routes.get('sent'), ['Default account · Profile a', 'Planned account · Profile b', 'Sent to · Profile c'])
  assert.deepEqual(routes.get('maybe'), ['Default account · Profile a', 'Delivery unknown · Profile c'])
  assert.equal(routes.has('same'), false)
  assert.equal(routes.has('fail'), false)
})
test('one notable limit per account and window, stable across refresh and changing severity', () => {
  const s = state({ ...account('a', 100), rejected: true })
  const rows = selectNotableLimits(s, now)
  assert.deepEqual(rows.map((r) => r.kind), ['exhausted', 'reserve'])
  assert.equal(new Set(rows.map((r) => r.id)).size, 2)
  assert.ok(rows.every((r) => r.recordedAt === now - minute && r.resetsAt === reset))
  assert.deepEqual(selectNotableLimits(state(account('a', 93), account('b', 100)), now + 1).map((r) => r.id), rows.map((r) => r.id))
  assert.deepEqual(selectNotableLimits(s, reset), [])
  const hit = state(account('a', 90), account('b', 90))
  hit.codexLimitHits = { b: now - 1000 }
  const [rejected] = selectNotableLimits(hit, now)
  assert.equal(rejected.kind, 'rejected')
  assert.equal(rejected.accountId, 'b')
  assert.equal(rejected.recordedAt, now - 1000)
  assert.equal(rejected.resetsAt, null)
  hit.readings = null
  const [unpaired] = selectNotableLimits(hit, now)
  assert.equal(unpaired.id, rejected.id)
  assert.equal(unpaired.recordedAt, rejected.recordedAt)
  assert.equal(unpaired.accountLabel, undefined)
})

test('delivery compares against its own provider and does not borrow a Codex label', () => {
  const s = state()
  s.readings!.claude.account = { id: 'a', label: 'Claude main' }
  const task: Task = { id: 'c', title: 'test', description: '', status: 'review', createdAt: 0, updatedAt: 0,
    delivery: { state: 'running', attemptId: 'attempt', accountId: 'b', paneId: 'cl' } }
  const { routes } = explainQuota(s, now, { ...workspace, tasks: [task], panes: [{ id: 'cl', agent: 'claude' }] })
  assert.deepEqual(routes.get('c'), ['Sent to · account not known'])
  task.delivery!.accountId = 'other-claude'
  const closed = explainQuota(s, now, { ...workspace, tasks: [task], panes: [],
    profiles: [{ id: 'other-claude', agent: 'claude', label: 'Claude backup' }] })
  assert.deepEqual(closed.routes.get('c'), ['Default account · Claude main', 'Sent to · Claude backup'])
})

test('a closed Claude pane with the shared default id cannot be attributed to a new Codex default', () => {
  const s = state(account('default', 20), account('b', 30))
  s.readings!.claude.account = { id: 'other', label: 'Current Claude' }
  const task: Task = { id: 'c', title: 'test', description: '', status: 'done', createdAt: 0, updatedAt: 0,
    delivery: { state: 'submitted', attemptId: 'attempt', accountId: 'default', paneId: 'cl' } }
  const profiles = [
    { agent: 'codex' as const, id: 'default', label: 'Codex home' },
    { agent: 'claude' as const, id: 'default', label: 'Claude home' }
  ]
  const open = explainQuota(s, now, { ...workspace, tasks: [task], profiles, panes: [{ id: 'cl', agent: 'claude' }] })
  assert.deepEqual(open.routes.get('c'), ['Default account · Current Claude', 'Sent to · Claude home'])
  s.readings!.codex = s.readings!.codexAccounts![1]
  for (const snapshot of [profiles, profiles.slice(0, 1), []]) {
    const closed = explainQuota(s, now, { ...workspace, tasks: [task], profiles: snapshot, panes: [] })
    assert.deepEqual(closed.routes.get('c'), ['Sent to · account not known'])
  }
  for (const id of ['b', 'removed', undefined]) {
    task.delivery!.accountId = id
    const closed = explainQuota(s, now, { ...workspace, tasks: [task], panes: [],
      profiles: [{ agent: 'claude', id: 'b', label: 'Claude backup' }] })
    assert.deepEqual(closed.routes.get('c'), ['Sent to · account not known'])
  }
})

test('a pane rejection is timed from the event even before the first snapshot', () => {
  const s = state()
  s.readings = null
  s.limitHits = { claude: now - minute }
  const [hit] = selectNotableLimits(s, now)
  assert.equal(hit.agent, 'claude')
  assert.equal(hit.kind, 'rejected')
  assert.equal(hit.recordedAt, now - minute)
  assert.deepEqual(selectNotableLimits(s, now + 60 * minute), [])
})

test('exclusions identify saved accounts without a pane and removed profiles still pinned to panes', () => {
  const { accounts } = explainQuota(state(account('a', 15), account('b', 20)), now, {
    ...workspace, ...oneCard, panes: [{ id: 'old', agent: 'codex', accountId: 'deleted' }]
  })
  assert.match(accounts.find((a) => a.accountId === 'b')!.exclusion!, /no workspace pane.*weekly.*reserve/i)
  assert.match(accounts.find((a) => a.accountId === 'deleted')!.exclusion!, /unavailable.*reset unknown.*reserve/i)
})
test('group identity separates identical window labels, ignoring disabled and legacy duplicates', () => {
  const s = state(account('a', 20), account('b', 10))
  s.readings!.antigravity = { ...account('pool', 100), agent: 'antigravity', source: 'antigravity-usage', rejected: true,
    groups: ['Gemini', 'Pro', 'Disabled'].map((id) => ({ id, label: id,
      limits: [{ id: 'w', label: 'Week', kind: 'weekly', status: id === 'Disabled' ? 'disabled' : 'active', window: account('pool', 100).weekly }]
    })) }
  const rows = selectNotableLimits(s, now)
  assert.equal(new Set(rows.map((r) => r.id)).size, 2)
  assert.match(explainQuota(s, now, oneCard).accounts.find((a) => a.agent === 'antigravity')!.exclusion!, /Gemini.*Week/)
})
test('Antigravity retains a newer pane rejection when only the other model group is exhausted', () => {
  const s = state(account('a', 20), account('b', 10))
  s.readings!.antigravity = { ...account('pool', 10), agent: 'antigravity', source: 'antigravity-usage',
    groups: [
      { id: 'gemini', label: 'Gemini Models', limits: [
        { id: 'week', label: 'Weekly', kind: 'weekly', status: 'active', window: account('pool', 10).weekly }
      ] },
      { id: 'claude', label: 'Claude and GPT models', limits: [
        { id: 'week', label: 'Weekly', kind: 'weekly', status: 'active', window: account('pool', 100).weekly }
      ] }
    ] }
  s.settings.antigravityQuotaGroup = 'gemini'
  s.limitHits = { antigravity: now - 1000 }
  const rows = selectNotableLimits(s, now)
  assert.deepEqual(rows.map((r) => [r.kind, r.recordedAt, r.resetsAt]), [
    ['exhausted', now - minute, reset], ['rejected', now - 1000, null]
  ])
  assert.notEqual(rows[0].id, rows[1].id)
  assert.match(rows[0].window, /Claude and GPT models/)
  assert.match(rows[1].message, /Pane reported a limit/)
  s.settings.antigravityQuotaGroup = 'claude'
  s.limitHits = {}
  assert.deepEqual(selectNotableLimits(s, now), [rows[0]])
})

test('only estimates crossing before reset are notable, and manual settings suppress them', () => {
  const s = state(account('a', 75), account('b', 20))
  for (const i of [15, 8, 0]) {
    for (const r of s.readings!.codexAccounts!) {
      r.observedAt = now - i * minute
      r.weekly!.usedPercent = r.account.id === 'a' ? 75 - i : 20 - i / 10
    }
    s.settings.quotaSamples = recordSamples(s.settings.quotaSamples ?? {}, s.readings, s.settings.manual, now - i * minute)
  }
  const rows = selectNotableLimits(s, now)
  assert.deepEqual(rows.map((r) => [r.kind, r.accountId, r.recordedAt]), [['forecast', 'a', now]])
  assert.match(rows[0].message, /estimate.*15m/i)
  s.settings.manual = { ...s.settings.manual, codex: 0 }
  assert.deepEqual(selectNotableLimits(s, now), [])
})

test('a queue handoff from Codex to Claude cannot carry the old account, even for a shared id', () => {
  for (const accountId of ['b', 'default']) {
    const s = state(account('a', 20), account(accountId, 30))
    s.readings!.claude.account = { id: 'default', label: 'Claude home' }
    const task: Task = { id: 'task', status: 'todo', title: '', description: '', createdAt: 0, updatedAt: 0 }
    const reservations = dispatchReservations('w', {
      queue: [{ workspaceId: 'w', taskId: task.id, agent: 'claude', accountId }],
      launching: {}, preparing: {}, dispatched: {}, accountUnits: {}
    })
    const { routes } = explainQuota(s, now, { ...workspace, tasks: [task], planned: new Map([[task.id, 'a']]), reservations })
    assert.deepEqual(routes.get(task.id), ['Planned account · account not known'])
  }
})

test('a provider-only pane event has its own time, independent of the default profile and its windows', () => {
  const s = state(account('a', 10), account('b', 20))
  s.readings!.claude = { ...account('home', 20), agent: 'claude', source: 'claude-usage' }
  s.limitHits = { claude: now - 1000 }
  const { limits, accounts } = explainQuota(s, now)
  assert.deepEqual(limits.map((l) => [l.agent, l.accountId, l.accountLabel, l.recordedAt, l.resetsAt]),
    [['claude', undefined, undefined, now - 1000, null]])
  assert.match(accounts.find((a) => a.agent === 'claude' && !a.accountId)?.notice ?? '', /account not known/i)
  assert.ok(accounts.every((a) => a.exclusion === null))
  assert.equal(accounts.find((a) => a.accountId === 'home')?.exclusion, null)
  const e = effective(s, 'claude', now)
  const share = computeShares(agentInputs(s, now), 10).find((r) => r.agent === 'claude')!
  assert.doesNotMatch(summary([{ e, share }], now), /Profile home/)
  s.readings!.claude.account = { id: 'next', label: 'Other profile' }
  assert.deepEqual(selectNotableLimits(s, now), limits)
  s.limitHitAccounts = { claude: 'next' }
  assert.deepEqual(selectNotableLimits(s, now).map((r) => [r.accountId, r.accountLabel]), [['next', 'Other profile']])
  s.limitHitAccounts = {}
  s.readings!.claude.rejected = true
  assert.deepEqual(selectNotableLimits(s, now).map((r) => [r.accountId, r.recordedAt]).sort(),
    [['next', now - minute], [undefined, now - 1000]].sort())
})

test('account exclusions follow planFor even when the preferred pane is occupied', async (t) => {
  const quota = useQuota.getState()
  const store = useStore.getState()
  const dispatch = useDispatch.getState()
  t.after(() => {
    useQuota.setState(quota)
    useStore.setState(store)
    useDispatch.setState(dispatch)
  })
  const s = state(account('a', 20), account('b', 30))
  s.settings.maxParallel = 2
  useQuota.setState(s)
  const todo: Task = { id: 'next', title: '', description: '', createdAt: 0, updatedAt: 0, status: 'todo' }
  const launch = { agent: 'codex' as const, workspaceId: 'w', taskId: 'held', accountId: 'a', at: now }
  for (const phase of ['working', 'active', 'sending', 'unknown', 'launching', 'preparing', 'absent', 'both busy', 'both idle', 'one card']) {
    await t.test(phase, () => {
      const w: Workspace = { ...workspace, tasks: [todo], panes: [
        { id: 'first', agent: 'codex', accountId: 'a' }, { id: 'second', agent: 'codex', accountId: 'b' }
      ] }
      if (phase === 'absent') w.panes.shift()
      if (phase === 'both idle') w.tasks.push({ ...todo, id: 'extra' })
      if (phase === 'active') w.tasks.push({ ...todo, id: 'held', status: 'in_progress', paneId: 'first' })
      if (phase === 'sending' || phase === 'unknown') w.tasks.push({ ...todo, id: 'held',
        delivery: { state: phase, attemptId: 'attempt', paneId: 'first' } })
      useStore.setState({ workspaces: [w], statuses: {
        first: phase === 'working' || phase === 'both busy' ? 'working' : 'idle',
        second: phase === 'both busy' ? 'working' : 'idle'
      } })
      useDispatch.setState({
        launching: phase === 'launching' ? { first: launch } : {},
        preparing: phase === 'preparing' ? { held: { ...launch, targetPaneId: 'first' } } : {}
      })
      const planned = planFor(w, now).accountIds!
      const expected = phase === 'both idle' ? { next: 'a', extra: 'b' } : { next: 'a' }
      assert.deepEqual(Object.fromEntries(planned), expected)
      const { accounts, assignments, routes } = explainQuota(s, now, { ...w, planned, statuses: useStore.getState().statuses,
        reservations: dispatchReservations(w.id, useDispatch.getState()) })
      for (const [id, account] of Object.entries(expected)) assert.equal(assignments.get(id)?.accountId, account)
      const reason = (id: string) => accounts.find((a) => a.accountId === id)!.exclusion?.split(' · ')[0] ?? null
      assert.equal(reason('a'), null)
      assert.equal(reason('b'), phase === 'both idle' ? null : 'No cards assigned to this account in this plan')
      const busy = !['absent', 'both idle', 'one card'].includes(phase)
      assert.deepEqual(routes.get('next'), ['Planned account · Profile a',
        ...(phase === 'absent' ? ['Opens a new pane'] : busy ? ['Waiting for an idle pane on this account'] : [])])
      if (phase === 'both idle') assert.deepEqual(routes.get('extra'), ['Default account · Profile a', 'Planned account · Profile b'])
    })
  }
})

test('idle panes holding tasks, pending sends and reserved launches cannot receive more work', () => {
  const s = state(account('a', 20), account('b', 30))
  const task: Task = { id: 't', title: '', description: '', createdAt: 0, updatedAt: 0, status: 'in_progress', paneId: 'p' }
  const plan = { ...workspace, panes: [{ id: 'p', agent: 'codex' as const, accountId: 'b' }], statuses: { p: 'idle' as const } }
  const launch = { agent: 'codex' as const, workspaceId: 'w', taskId: 't', accountId: 'b', at: now }
  for (const phase of ['active', 'sending', 'unknown', 'launching', 'preparing', 'free'] as const) {
    const reservations = dispatchReservations('w', { queue: [], dispatched: {}, accountUnits: {},
      launching: phase === 'launching' ? { p: launch } : {},
      preparing: phase === 'preparing' ? { t: { ...launch, targetPaneId: 'p' } } : {} })
    const tasks: Task[] = phase === 'active' ? [task] : phase === 'sending' || phase === 'unknown'
      ? [{ ...task, status: 'todo', delivery: { state: phase, attemptId: 'attempt', paneId: 'p' } }] : []
    const { accounts, routes } = explainQuota(s, now, { ...plan, tasks: [...tasks, next], reservations,
      planned: new Map([[next.id, 'b']]) })
    assert.equal(accounts.find((a) => a.accountId === 'b')!.exclusion, null)
    assert.deepEqual(routes.get(next.id), ['Default account · Profile a', 'Planned account · Profile b',
      ...(phase === 'free' ? [] : ['Waiting for an idle pane on this account'])], phase)
  }
})

test('account evidence across all six row kinds, three provider relations and three id forms', async (t) => {
  for (const row of ['planned', 'queued', 'sending', 'running', 'rejection', 'exclusion'] as const) {
    for (const owner of ['matches', 'differs', 'unknown']) {
      for (const id of ['backup', undefined, 'default']) {
        await t.test([row, owner, id ?? 'missing'].join(' / '), () => {
          const known = owner === 'matches' && !!id
          const s = state(account('main', 10), account(known ? id : 'other', 20))
          if (owner === 'differs' && id) s.readings!.claude.account = { id, label: 'Foreign profile' }
          const task: Task = { id: 'task', status: 'todo', title: '', description: '', createdAt: 0, updatedAt: 0 }
          if (row === 'sending' || row === 'running') {
            task.delivery = { state: row, attemptId: 'attempt', paneId: 'p', accountId: id }
          }
          if (row === 'rejection') {
            if (id) s.codexLimitHits = { [id]: now - 500 }
            else s.limitHits = { codex: now - 500 }
          }
          const facts = explainQuota(s, now, {
            ...workspace, tasks: [task], panes: [{ id: 'p', agent: 'codex', accountId: row === 'exclusion' ? id : undefined }],
            statuses: { p: 'working' },
            planned: row === 'exclusion' ? new Map([[task.id, 'main']])
              : row === 'planned' && id ? new Map([[task.id, id]]) : undefined,
            reservations: row === 'queued' ? new Map([[task.id, { agent: 'codex', accountId: id, starting: false }]]) : undefined
          })
          if (row === 'rejection') {
            const hits = facts.limits.filter((l) => l.kind === 'rejected')
            assert.equal(hits.length, 1)
            assert.equal(hits[0].agent, 'codex')
            assert.equal(hits[0].accountLabel, known ? 'Profile ' + id : undefined)
            assert.equal(hits[0].recordedAt, now - 500)
          } else if (row === 'exclusion') {
            const paneRow = facts.accounts.find((a) => a.agent === 'codex' && a.accountId === id)
            assert.equal(paneRow?.accountLabel, known ? 'Profile ' + id : undefined)
            const unassigned = facts.accounts.filter((a) => a.exclusion?.startsWith('No cards assigned to this account in this plan'))
            assert.deepEqual(unassigned.map((a) => [a.agent, a.accountId]), known ? [['codex', id]] : [])
            assert.ok(!facts.accounts.some((a) => a.exclusion?.includes('Waiting for an idle pane')))
          } else {
            const lines = facts.routes.get(task.id) ?? []
            if (known) assert.ok(lines.some((line) => line.endsWith(' · Profile ' + id)))
            else if (row === 'planned' && !id) assert.deepEqual(lines, [])
            else {
              assert.equal(lines.length, 1)
              assert.match(lines[0], / · account not known$/)
            }
          }
        })
      }
    }
  }
})

test('the missing default pane is an exclusion only when launch capacity runs out', (t) => {
  const quota = useQuota.getState()
  const store = useStore.getState()
  const dispatch = useDispatch.getState()
  t.after(() => { useQuota.setState(quota); useStore.setState(store); useDispatch.setState(dispatch) })
  for (const phase of ['available', 'lower headroom', 'parallel', 'full', 'preparing']) {
    const s = state(account('a', phase === 'lower headroom' ? 60 : 20), account('b', 30))
    s.settings.maxParallel = phase === 'parallel' ? 1 : 2
    const w: Workspace = { ...workspace, tasks: [next], panes: [{ id: 'second', agent: 'codex', accountId: 'b' }] }
    if (phase === 'full') while (w.panes.length < MAX_PANES) w.panes.push({ id: 's' + w.panes.length, agent: 'shell' })
    const statuses = { second: 'idle' as const }
    useStore.setState({ workspaces: [w], statuses })
    useQuota.setState(s)
    useDispatch.setState({ queue: [], launching: {}, preparing: phase === 'preparing'
      ? { held: { workspaceId: w.id, taskId: 'held', agent: 'codex', at: now, accountId: 'a' } } : {} })
    const planned = planFor(w, now).accountIds!
    assert.equal(planned.get(next.id), phase === 'available' ? 'a' : 'b', phase)
    const { accounts } = explainQuota(s, now, { ...w, planned, statuses,
      reservations: dispatchReservations(w.id, useDispatch.getState()) })
    const reason = accounts.find((a) => a.accountId === 'a')!.exclusion?.split(' · ')[0] ?? null
    assert.equal(reason, phase === 'available' ? null : phase === 'lower headroom'
      ? 'No cards assigned to this account in this plan' : 'No pane, and no room to start one', phase)
  }
})

test('a busy default account opens a new pane only while a launch slot is free', () => {
  const s = state(account('a', 20), account('b', 30))
  s.settings.maxParallel = 2
  const plan = { ...workspace, ...oneCard, panes: [{ id: 'first', agent: 'codex' as const, accountId: 'a' }],
    statuses: { first: 'working' as const } }
  assert.equal(explainQuota(s, now, plan).routes.get(next.id)?.at(-1), 'Opens a new pane')
  assert.equal(explainQuota(s, now, plan).launchable, 'a')
  const reservations = new Map([['held', { agent: 'codex' as const, starting: true }]])
  assert.equal(explainQuota(s, now, { ...plan, reservations }).routes.get(next.id)?.at(-1), 'Waiting for an idle pane on this account')
  assert.equal(explainQuota(s, now, { ...plan, reservations }).launchable, undefined)
})
