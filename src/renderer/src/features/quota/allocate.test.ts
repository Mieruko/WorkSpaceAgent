/**
 * npx --no-install tsx --tsconfig tsconfig.web.json --test src/renderer/src/features/quota/allocate.test.ts
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StoreApi } from 'zustand'
import { DEFAULT_QUOTA_SETTINGS, QUOTA_AGENTS, type CodexAccountQuota, type QuotaAgent } from '@shared/features/quota'
import type { Workspace } from '@shared/types'
import { useStore } from '../../store'
import { allocate, computeShares, effectiveUsed, largestRemainder, pickAgent, type AgentInput } from './allocate'
import { assignedAgent, planFor, pump, runPlan, useDispatch } from './dispatch'
import { AgentCard } from './AgentCard'
import { Distribution } from './Distribution'
import { effective, useQuota } from './store'
import { dispatchReservations, explainQuota } from './limits'
import { QuotaView } from './QuotaView'
import { QuotaMeter } from './QuotaMeter'
import { useSwarms } from '../swarm/store'

let failed = 0
let passed = 0

function eq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) passed++
  else {
    failed++
    console.error(`FAIL ${label}\n  expected ${e}\n  actual   ${a}`)
  }
}

const agent = (name: QuotaAgent, fiveHourUsed: number | null, weeklyUsed: number | null, extra: Partial<AgentInput> = {}): AgentInput => ({
  agent: name,
  fiveHourUsed,
  weeklyUsed,
  capacity: 1,
  installed: true,
  included: true,
  rejected: false,
  ...extra
})

const tasks = (n: number): { id: string }[] => Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}` }))
const counts = (m: Map<QuotaAgent, number>): Record<string, number> => Object.fromEntries(m)

// Claude 90% of its 5-hour window used vs Codex 28% (the readings that motivated the feature).
{
  const agents = [agent('claude', 90, 20), agent('codex', 28, 14)]
  const shares = computeShares(agents, 5)
  eq(shares.map((s) => Math.round((s.left ?? 0) * 100)), [10, 72], 'left uses the tighter window')
  eq(shares.map((s) => Math.round(s.weight * 1000)), [122, 878], 'weights in proportion to headroom')
  eq(counts(allocate(tasks(9), agents, { reservePercent: 5 }).counts), { claude: 1, codex: 8 }, '9 tasks: 1.10 / 7.90')
  eq(counts(allocate(tasks(10), agents, { reservePercent: 5 }).counts), { claude: 1, codex: 9 }, '10 tasks: 1.22 / 8.78')
  eq(counts(allocate(tasks(20), agents, { reservePercent: 5 }).counts), { claude: 2, codex: 18 }, '20 tasks: 2.44 / 17.56')
}

// Weekly window is the binding one.
{
  const shares = computeShares([agent('claude', 10, 95), agent('codex', 50, 50)], 3)
  eq(shares.map((s) => Math.round((s.left ?? 0) * 100)), [5, 50], 'weekly limit binds')
}

// Capacity: 30% of a big plan outweighs 30% of a small one.
{
  const agents = [agent('claude', 70, 0, { capacity: 4 }), agent('codex', 70, 0)]
  eq(counts(allocate(tasks(10), agents, { reservePercent: 5 }).counts), { claude: 8, codex: 2 }, 'capacity 4:1')
}

// One agent excluded by the user, one not installed, one unknown.
{
  const agents = [agent('claude', 10, 10, { included: false }), agent('codex', 50, 50), agent('antigravity', null, null)]
  const plan = allocate(tasks(5), agents, { reservePercent: 5 })
  eq(plan.shares.map((s) => s.reason), ['excluded', null, 'unknown'], 'exclusion reasons')
  eq(counts(plan.counts), { codex: 5 }, 'everything to the only eligible agent')
  const notInstalled = computeShares([agent('antigravity', 0, 0, { installed: false })], 5)
  eq(notInstalled[0].reason, 'not-installed', 'not installed')
}

// All agents exhausted: reserve, rejected, 100%.
{
  const agents = [agent('claude', 97, 10), agent('codex', 20, 20, { rejected: true }), agent('antigravity', 100, null)]
  const plan = allocate(tasks(4), agents, { reservePercent: 5 })
  eq(plan.shares.map((s) => s.reason), ['reserve', 'rejected', 'reserve'], 'exhausted reasons')
  eq([...plan.assignments.values()], [null, null, null, null], 'nothing assigned')
  eq(counts(plan.counts), {}, 'no counts')
}

// Reserve threshold edge: exactly at the reserve is still allowed.
{
  const shares = computeShares([agent('claude', 95, 0), agent('codex', 96, 0)], 5)
  eq(shares.map((s) => s.reason), [null, 'reserve'], '5% left passes, 4% does not')
}

function* reserveCases() {
  for (let reservePercent = 0; reservePercent <= 50; reservePercent++) {
    for (const delta of [-0.01, 0, 0.01]) {
      const used = 100 - reservePercent - delta
      const eligible = delta > 0 || (delta === 0 && reservePercent > 0)
      yield { reservePercent, used, eligible, label: `${used}% used at ${reservePercent}% reserve` }
    }
  }
}

test('either window can bind at the reserve, including exhaustion at zero', () => {
  for (const { reservePercent, used, eligible, label } of reserveCases()) {
    for (const input of [agent('codex', used, 10), agent('codex', null, used)]) {
      const plan = allocate(tasks(1), [input], { reservePercent })
      assert.equal(plan.shares[0].reason, eligible ? null : 'reserve', label)
      assert.equal(plan.assignments.get('t1'), eligible ? 'codex' : null, label)
    }
  }
  const noCapacity = agent('codex', 90, null, { capacity: 0 })
  assert.equal(computeShares([noCapacity], 10)[0].reason, 'reserve')
  const justUnder = agent('codex', 90.00000000000001, null)
  assert.equal(computeShares([justUnder], 10)[0].reason, 'reserve')
})

function reading(id: string, usedPercent: number): CodexAccountQuota {
  return {
    agent: 'codex', account: { id, label: 'Profile ' + id }, source: 'codex-live', observedAt: 1, stale: false,
    rejected: false, fiveHour: { usedPercent: 8, resetsAt: null }, weekly: { usedPercent, resetsAt: null }
  }
}

const availability = {
  codex: true, claude: false, antigravity: false, cursor: false,
  'gemini-cli': false, copilot: false, aider: false, shell: true
}

test('the Claude card shows a reset without claiming a new usage reading after restart', () => {
  const now = Date.now()
  const claude = { ...reading('C', 100), agent: 'claude' as const, source: 'claude-usage' as const,
    stale: true, error: 'offline', fiveHour: null, weekly: { usedPercent: 100, resetsAt: now - 1 } }
  const state = { ...useQuota.getInitialState(), readings: { claude, codex: reading('A', 20) } }
  const html = renderToStaticMarkup(createElement(AgentCard, {
    share: computeShares([agent('claude', null, null)], 10)[0],
    e: effective(state, 'claude', now, null), now, installed: true
  }))
  assert.match(html, /reset since this reading/i)
  assert.doesNotMatch(html, /100% left|0% used/)
})

test('the plan explains the first automatic quota check until it settles', (t) => {
  const { setup, inspect } = quotaScenario(t)
  setup(1, 'claude')
  const q = useQuota.getInitialState()
  q.readings = null
  q.settings = { ...q.settings, autoDispatch: { w: true }, manual: { ...q.settings.manual, claude: 20 } }
  useQuota.setState(q)
  const waiting = /Auto-dispatch is waiting for the first quota check/
  assert.ok(waiting.test(inspect().html))
  q.readError = 'offline'
  useQuota.setState(q)
  assert.ok(!waiting.test(inspect().html))
})

for (const provider of QUOTA_AGENTS) {
  test(provider + ' shows no percentage for a live window that expired during a failed refresh', (t) => {
    const { setup, inspect } = quotaScenario(t)
    setup(1, 'codex')
    const q = useQuota.getInitialState()
    const weekly = { usedPercent: 100, resetsAt: Date.now() - 1 }
    q.readError = 'offline'
    q.availability = { ...q.availability!, antigravity: true }
    if (provider === 'antigravity') {
      q.readings!.antigravity = { agent: provider, source: 'antigravity-usage', observedAt: 1,
        stale: false, rejected: false, weekly, fiveHour: null, groups: [{ id: 'pool', label: 'Pool',
          limits: [{ id: 'weekly', label: 'Weekly', kind: 'weekly', status: 'active', window: weekly }] }] }
    } else Object.assign(q.readings![provider], { weekly })
    useQuota.setState(q)
    const card = inspect().html.split('data-agent="' + provider + '"')[1].split('</article>')[0]
    assert.ok(card.includes('reset since this reading'))
    assert.equal(card.match(/100% left|>0% used|aria-valuenow="0"/g), null)
  })
}

test('the Antigravity summary and top bar omit expired usage even in a mixed pool', (t) => {
  const { setup, inspect } = quotaScenario(t)
  setup(1, 'codex')
  const q = useQuota.getInitialState()
  q.availability = { ...q.availability!, antigravity: true }
  const weekly = { usedPercent: 100, resetsAt: Date.now() - 1 }
  const pool = { id: 'pool', label: 'Pool', limits: [
    { id: 'weekly', label: 'Weekly', kind: 'weekly' as const, status: 'active' as const, window: weekly }
  ] }
  q.readings!.antigravity = { agent: 'antigravity', source: 'antigravity-usage', observedAt: 1,
    stale: false, rejected: false, weekly, fiveHour: null, groups: [pool] }
  useQuota.setState(q)
  const bar = () => renderToStaticMarkup(createElement(QuotaMeter))
  assert.ok(!bar().includes('Pool 0% used'))
  assert.ok(!inspect().html.includes('Antigravity has 100%'))
  pool.limits.push({ ...pool.limits[0], id: 'other', label: 'Other', window: { usedPercent: 25, resetsAt: Date.now() + 60000 } })
  assert.match(bar(), /Pool 25% used.*Weekly: unknown.*Other: 75% left/)
})

test('a saved Codex log window marked unread after reset has no percentage on its account card', (t) => {
  const { setup, inspect } = quotaScenario(t)
  setup(1, 'codex')
  const account = useQuota.getInitialState().readings!.codexAccounts![0]
  const weekly = { usedPercent: 100, resetsAt: Date.now() - 1, resetPending: true }
  Object.assign(account, { source: 'codex-log', stale: true, weekly })
  const html = inspect().html.split('data-account-id="A"')[1].split('</section>')[0]
  assert.match(html, /reset since this reading/i)
  assert.doesNotMatch(html, /100% left|>0% used/)
})

test('the card shows a positive share when Distribution assigns one of 251 tasks at the reserve', () => {
  const workspace: Workspace = {
    id: 'w', name: 'w', path: '.', layout: null, autoArrange: true,
    panes: [{ id: 'second', agent: 'codex', accountId: 'B' }],
    tasks: tasks(251).map(({ id }) => ({ id, title: id, description: '', status: 'todo', createdAt: 0, updatedAt: 0 }))
  }
  // The preferred profile has no quota. QuotaView passes the active plan's share to AgentCard.
  const codex = reading('A', 100)
  useStore.setState({ workspaces: [workspace], loaded: true, statuses: { second: 'idle' } })
  useQuota.setState({
    settingsLoaded: true, availability: { ...availability, claude: true },
    settings: { ...DEFAULT_QUOTA_SETTINGS, reservePercent: 10, capacity: { claude: 25, codex: 1, antigravity: 1 } },
    readings: {
      claude: { ...reading('C', 0), agent: 'claude', fiveHour: null },
      codex, codexAccounts: [codex, reading('B', 90)]
    }
  })
  const now = Date.now()
  const plan = planFor(workspace, now)
  const card = (agent: QuotaAgent) => renderToStaticMarkup(createElement(AgentCard, {
    share: plan.shares[QUOTA_AGENTS.indexOf(agent)], e: effective(useQuota.getState(), agent, now), now, installed: true
  }))
  assert.deepEqual([...plan.accountIds!.values()], ['B'])
  const { assignments, routes } = explainQuota(useQuota.getState(), now, {
    tasks: workspace.tasks, planned: plan.accountIds, providers: plan.assignments
  })
  const distribution = renderToStaticMarkup(createElement(Distribution, { workspace, plan, assignments, routes, reservations: new Map() }))
  assert.ok(distribution.includes('Claude 250 · Codex 1'))
  assert.ok(distribution.includes('Default account · Profile A'))
  assert.ok(distribution.includes('Planned account · Profile B'))
  assert.match(card('codex'), /Gets <strong>&lt;1%<\/strong> of new work/)
  assert.match(card('claude'), /Gets <strong>&gt;99%<\/strong> of new work/)
})

// React's server renderer uses Zustand's initial snapshots. Keep them in sync
// with the live stores read by planFor and restore both after each test.
function quotaScenario(t: TestContext) {
  const quota = useQuota.getInitialState()
  const dispatch = useDispatch.getInitialState()
  const store = useStore.getInitialState()
  function restoreAfterTest<T extends object>(hook: StoreApi<T>): void {
    const initial = hook.getInitialState()
    const saved = { ...initial }
    const live = hook.getState()
    t.after(() => {
      Object.assign(initial, saved)
      hook.setState(live)
    })
  }
  restoreAfterTest(useQuota)
  restoreAfterTest(useDispatch)
  restoreAfterTest(useStore)
  const workspace: Workspace = {
    id: 'w', name: 'w', path: '.', layout: null, autoArrange: true, tasks: [],
    panes: [{ id: 'first', agent: 'codex', accountId: 'A' }, { id: 'second', agent: 'codex', accountId: 'B' },
      { id: 'other', agent: 'claude', accountId: 'C' }]
  }
  function setup(count: number, provider: 'codex' | 'claude', condition = 'eligible') {
    workspace.tasks = tasks(count).map(({ id }) => ({ id, title: id, description: '', status: 'todo', createdAt: 0, updatedAt: 0 }))
    const codex = reading('A', 20)
    quota.readings = { claude: { ...reading('C', 30), agent: 'claude', source: 'claude-usage' },
      codex, codexAccounts: [codex, reading('B', condition === 'exhausted' ? 100 : 20)] }
    quota.availability = { ...availability, claude: true }
    quota.settings = { ...DEFAULT_QUOTA_SETTINGS, maxParallel: 1,
      overrides: Object.fromEntries(workspace.tasks.map(({ id }) => [id, provider])) }
    store.statuses = { first: 'idle', second: condition === 'busy' ? 'working' : 'idle', other: 'idle' }
    dispatch.queue = []
    dispatch.launching = {}
    dispatch.preparing = {}
    useStore.setState({ workspaces: [workspace], statuses: store.statuses })
    useQuota.setState(quota)
    useDispatch.setState(dispatch)
    return workspace.tasks
  }
  function inspect() {
    useDispatch.setState(dispatch)
    const now = Date.now()
    const plan = planFor(workspace, now)
    const facts = explainQuota(quota, now, { ...workspace, statuses: store.statuses,
      planned: plan.accountIds, providers: new Map([...plan.assignments.keys()].map((id) => [id, assignedAgent(plan, id)])),
      reservations: dispatchReservations(workspace.id, dispatch) })
    const html = renderToStaticMarkup(createElement(QuotaView, { workspace }))
    return { ...facts, html, plan }
  }
  return { setup, inspect, dispatch }
}

test('Claude gets the only card and both idle Codex accounts explain why', (t) => {
  const { setup, inspect } = quotaScenario(t)
  const [card] = setup(1, 'claude')
  const { plan, accounts, html } = inspect()
  assert.equal(assignedAgent(plan, card.id), 'claude')
  for (const row of accounts.filter((a) => a.agent === 'codex')) {
    assert.match(row.exclusion ?? '', /Cards in this plan go to Claude/)
  }
  assert.equal(html.match(/Cards in this plan go to Claude/g)?.length, 2)
})

test('after A finishes the first of two cards, B keeps the only queued card at maxParallel 1', (t) => {
  const { setup, inspect, dispatch } = quotaScenario(t)
  const [first, second] = setup(2, 'codex')
  assert.deepEqual([...inspect().plan.accountIds!.values()], ['A', 'B'])
  first.status = 'done'
  first.delivery = { state: 'running', paneId: 'first', accountId: 'A', attemptId: 'finished' }
  dispatch.queue = [{ workspaceId: 'w', taskId: second.id, agent: 'codex', accountId: 'B' }]
  const { accounts, html, plan } = inspect()
  assert.equal(plan.accountIds!.get(second.id), 'A')
  assert.match(html, /Planned account · Profile B/)
  assert.equal(accounts.find((a) => a.accountId === 'B')!.exclusion, null)
  assert.match(accounts.find((a) => a.accountId === 'A')!.exclusion ?? '', /no cards assigned/i)
})

test('assignments, exclusions and rendered account routes agree across 96 plan snapshots', (t) => {
  const { setup, inspect, dispatch } = quotaScenario(t)
  let cases = 0
  for (const count of [0, 1, 2, 3]) {
    for (const phase of ['reserved', 'sending', 'running', 'planned'] as const) {
      for (const agent of ['codex', 'claude'] as const) {
        for (const condition of ['eligible', 'busy', 'exhausted']) {
          const label = [count, phase, agent, condition].join(' / ')
          const cards = setup(count, agent, condition)
          for (const [i, task] of cards.entries()) {
            const accountId = agent === 'claude' ? 'C' : i % 2 ? 'A' : 'B'
            const paneId = agent === 'claude' ? 'other' : i % 2 ? 'first' : 'second'
            if (phase === 'reserved') {
              dispatch.queue.push({ workspaceId: 'w', taskId: task.id, agent, accountId: agent === 'codex' ? accountId : undefined })
            } else if (phase !== 'planned') {
              task.delivery = { attemptId: task.id, paneId, state: phase, accountId }
              if (phase === 'running') task.status = 'in_progress'
            }
          }
          const { accounts, assignments, html, plan } = inspect()
          assert.equal(assignments.size, count, label)
          for (const [i, card] of cards.entries()) {
            const entry = assignments.get(card.id)!
            assert.equal(entry.state, phase, label)
            assert.equal(entry.agent, agent, label)
            const expected = phase === 'planned' ? plan.accountIds?.get(card.id)
              : agent === 'codex' ? (i % 2 ? 'A' : 'B') : phase === 'reserved' ? undefined : 'C'
            assert.equal(entry.accountId, expected, label)
          }
          for (const row of accounts) {
            const named = [...assignments.values()].some((item) => item.agent === row.agent &&
              !!item.accountId && item.accountId === row.accountId)
            assert.equal(row.exclusion === null, !assignments.size || named, label + ' ' + row.accountId)
            const section = row.agent === 'codex'
              ? html.split('data-account-id="' + row.accountId + '"')[1].split('</section>')[0]
              : html.split('data-agent="' + row.agent + '"')[1].split('</article>')[0]
            const excluded = section.includes('qt-explanation qt-card__warn')
            assert.equal(excluded, !!row.exclusion, label)
            if (html.includes('Planned account · ' + row.accountLabel)) assert.equal(excluded, false, label)
          }
          cases++
        }
      }
    }
  }
  assert.equal(cases, 96)
})

test('queued, launching and preparing cards keep their account after the first card finishes', (t) => {
  const quota = useQuota.getInitialState()
  const dispatch = useDispatch.getInitialState()
  const oldQuota = { ...quota }
  const oldDispatch = { ...dispatch }
  const live = useQuota.getState()
  const store = useStore.getState()
  t.after(() => {
    Object.assign(quota, oldQuota)
    Object.assign(dispatch, oldDispatch)
    useQuota.setState(live)
    useStore.setState(store)
  })
  const workspace: Workspace = {
    id: 'w', name: 'w', path: '.', layout: null, autoArrange: true,
    panes: [{ id: 'first', agent: 'codex', accountId: 'A' }, { id: 'second', agent: 'codex', accountId: 'B' }],
    tasks: ['one', 'two', 'three'].map((id) => ({ id, title: id, description: '', status: 'todo', createdAt: 0, updatedAt: 0 }))
  }
  const codex = reading('A', 30)
  quota.readings = { claude: { ...codex, agent: 'claude' }, codex, codexAccounts: [codex, reading('B', 40)] }
  quota.settings = { ...DEFAULT_QUOTA_SETTINGS, maxParallel: 1 }
  quota.availability = availability
  useQuota.setState(quota)
  useStore.setState({ workspaces: [workspace], statuses: { first: 'idle', second: 'idle' } })
  const initial = planFor(workspace)
  assert.deepEqual([...initial.accountIds!.values()], ['A', 'B', 'A'])
  workspace.tasks[0].status = 'done'
  assert.deepEqual([...planFor(workspace).accountIds!.values()], ['A', 'B'])
  const [second, third] = workspace.tasks.slice(1).map(({ id }) => ({
    workspaceId: workspace.id, taskId: id, agent: 'codex' as const, accountId: initial.accountIds!.get(id)
  }))
  const rows = () => renderToStaticMarkup(createElement(QuotaView, { workspace })).split('<li class="qt-task">').slice(1)
  for (const phase of ['queue', 'launching', 'preparing']) {
    dispatch.queue = phase === 'queue' ? [second, third] : [third]
    dispatch.launching = phase === 'launching' ? { second: { ...second, at: 1 } } : {}
    dispatch.preparing = phase === 'preparing' ? { two: { ...second, at: 1 } } : {}
    const [two, three] = rows()
    assert.match(two, /two.*Planned account · Profile B/, phase)
    assert.doesNotMatch(three, /Profile B/, phase)
  }
  dispatch.preparing = {}
  dispatch.queue = [{ ...second, agent: 'claude' }]
  assert.match(rows()[0], /two.*Planned account · account not known/)
  assert.doesNotMatch(rows()[0], /Profile [AB]/)
  dispatch.queue = [{ ...third, workspaceId: 'other' }]
  assert.match(rows()[1], /three.*Planned account · Profile B/)

  workspace.tasks[0].status = 'in_progress'
  workspace.tasks[0].paneId = 'second'
  const next = planFor(workspace)
  assert.deepEqual([...next.accountIds!.values()], ['A', 'B'])
  assert.equal(next.codexAccounts?.find((a) => a.id === 'B')?.idle, false)
  assert.match(rows()[1], /Planned account · Profile B.*Waiting for an idle pane on this account/)
})

test('Quota renders provider readings apart from manual estimates, member tokens, cost and receipts', (t) => {
  // Zustand's server snapshot is the initial state, even when planFor reads the live store.
  const initial = useQuota.getInitialState()
  const swarm = useSwarms.getInitialState()
  const oldQuota = { ...initial }
  const oldSwarm = { ...swarm }
  const live = useQuota.getState()
  t.after(() => {
    Object.assign(initial, oldQuota)
    Object.assign(swarm, oldSwarm)
    useQuota.setState(live)
  })
  const codex = reading('A', 30)
  const workspace: Workspace = {
    id: 'w', name: 'w', path: '.', layout: null, autoArrange: true, panes: [],
    tasks: [{ id: 'sent', title: 'Delivered card', description: '', status: 'review', createdAt: 0, updatedAt: 0,
      delivery: { attemptId: 'test', paneId: 'closed', state: 'running', accountId: 'B' } }]
  }
  initial.availability = availability
  initial.settings = { ...DEFAULT_QUOTA_SETTINGS, manual: { ...DEFAULT_QUOTA_SETTINGS.manual, codex: 42 } }
  initial.readings = { claude: { ...codex, agent: 'claude' }, codex, codexAccounts: [codex, reading('B', 100)] }
  useQuota.setState(initial)
  swarm.swarms = [{ id: 'team', workspaceId: 'w', root: '.', mission: '', members: [], status: 'running', boardSlug: '', createdAt: 0 }]
  swarm.members = [{ swarmId: 'team', name: 'member', paneId: 'p', activity: 'idle', pending: 0,
    usage: { input: 1000, output: 200, usd: 1.25, quotaWeek: 99, context: 900, requests: 1 } }]
  const page = renderToStaticMarkup(createElement(QuotaView, { workspace }))
  assert.match(page, /Provider quota · Codex · Profile A has 70%/)
  assert.ok(page.includes('Internal tokens ' + (1200).toLocaleString() + ' · Estimated API cost $1.25'))
  assert.match(page, /Delivered card.*Default account · Profile A · Sent to · Profile B/)
  assert.match(page, /Manual estimate.*42%/i)
  const meter = renderToStaticMarkup(createElement(QuotaMeter))
  assert.match(meter, /Provider quota.*Profile A.*weekly 30% used/)
  assert.doesNotMatch(meter, /42%|1\.25|99%/)
  initial.availability = { ...availability, claude: true }
  initial.readings.claude = { ...reading('Home', 15), agent: 'claude', source: 'claude-usage' }
  initial.limitHits = { claude: Date.now() - 1000 }
  const warning = renderToStaticMarkup(createElement(QuotaView, { workspace }))
  assert.match(warning, /Claude · Pane reported a limit · account not known/)
  assert.doesNotMatch(warning, /Claude · Profile Home .*limit hit/)
  const tooltip = renderToStaticMarkup(createElement(QuotaMeter))
  assert.match(tooltip, /Claude.*Pane reported a limit · account not known/)
  assert.doesNotMatch(tooltip, /Profile Home/)
  initial.readings = null
  const manual = renderToStaticMarkup(createElement(QuotaMeter))
  assert.match(manual, /class="qt-mini".*Manual estimate.*Codex 42% used/)
  assert.doesNotMatch(manual, /Provider quota|qt-mini__bars/)
})

for (const auto of [false, true]) {
  test(`quota card, plan and receiving pane agree at the reserve for ${auto ? 'Auto-dispatch' : 'Run plan'}`, async () => {
    const sent: [string, string][] = []
    const submitTask = async (pane: string, _text: string, attemptId: string, account: string) => {
      sent.push([pane, account])
      return { attemptId, submitted: true }
    }
    Object.assign(globalThis, { window: { api: { store: { checkpoint: async () => {} }, pty: { submitTask } } } })
    for (const { reservePercent, used, eligible, label } of reserveCases()) {
      sent.length = 0
      const w: Workspace = {
        id: 'w', name: 'w', path: '.', layout: null, autoArrange: true,
        panes: [{ id: 'first', agent: 'codex', accountId: 'A' }, { id: 'second', agent: 'codex', accountId: 'B' }],
        tasks: [{ id: 't', title: 'test', description: '', status: 'todo', createdAt: 0, updatedAt: 0 }]
      }
      const codex = reading('B', used)
      useStore.setState({ workspaces: [w], loaded: true, statuses: { first: 'idle', second: 'idle' } })
      useDispatch.setState({ queue: [], launching: {}, preparing: {}, dispatched: {} })
      useQuota.setState({
        settingsLoaded: true, settings: { ...DEFAULT_QUOTA_SETTINGS, reservePercent, autoDispatch: { w: auto } },
        availability,
        readings: { claude: { ...codex, agent: 'claude' }, codex, codexAccounts: [reading('A', 100), codex] }
      })
      const now = Date.now()
      const plan = planFor(w, now)
      const card = plan.shares[QUOTA_AGENTS.indexOf('codex')]
      assert.equal(card.reason, eligible ? null : 'reserve', label)
      assert.equal(plan.assignments.get('t'), eligible ? 'codex' : null, label)
      assert.equal(plan.accountIds?.get('t'), eligible ? 'B' : undefined, label)
      if (auto) pump()
      else runPlan(w)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(sent, eligible ? [['second', 'B']] : [], label)
      const task = useStore.getState().workspaces[0].tasks[0]
      assert.equal(task.status, eligible ? 'in_progress' : 'todo', label)
      assert.equal(task.delivery?.accountId, plan.accountIds?.get('t'), label)
    }
  })
}

// Sizes: units are apportioned, then tasks packed biggest-first onto the furthest-behind agent.
{
  const sized = [
    { id: 'a', size: 'S' as const },
    { id: 'b', size: 'L' as const },
    { id: 'c', size: 'S' as const },
    { id: 'd', size: 'M' as const },
    { id: 'e', size: 'L' as const },
    { id: 'f', size: 'S' as const }
  ]
  const plan = allocate(sized, [agent('claude', 50, 0), agent('codex', 50, 0)], { reservePercent: 5, useSizes: true })
  eq(counts(plan.targets), { claude: 7, codex: 6 }, '13 units split 7/6')
  eq(counts(plan.units), { claude: 7, codex: 6 }, 'packing meets targets')
  eq(Object.fromEntries(plan.assignments), { a: 'codex', b: 'claude', c: 'claude', d: 'claude', e: 'codex', f: 'codex' }, 'packing order')

  const skewed = allocate(sized, [agent('claude', 90, 0), agent('codex', 10, 0)], { reservePercent: 5, useSizes: true })
  // 13 units × 0.1 = 1.3 → Claude 1 unit; it gets one small task, the big ones go to Codex.
  eq(counts(skewed.units), { claude: 1, codex: 12 }, 'skewed units')
  eq(skewed.assignments.get('b'), 'codex', 'L task to the agent with room')

  const ignored = allocate(sized, [agent('claude', 50, 0), agent('codex', 50, 0)], { reservePercent: 5 })
  eq(counts(ignored.counts), { claude: 3, codex: 3 }, 'sizes off: one unit each')
}

// Rounding: largest remainder always hands out exactly n, deterministically.
{
  const three = [
    { agent: 'claude' as const, weight: 1 / 3 },
    { agent: 'codex' as const, weight: 1 / 3 },
    { agent: 'antigravity' as const, weight: 1 / 3 }
  ]
  eq(counts(largestRemainder(10, three)), { claude: 4, codex: 3, antigravity: 3 }, 'thirds of 10')
  eq(counts(largestRemainder(2, three)), { claude: 1, codex: 1, antigravity: 0 }, 'thirds of 2')
  const uneven = [
    { agent: 'claude' as const, weight: 0.5 },
    { agent: 'codex' as const, weight: 0.3 },
    { agent: 'antigravity' as const, weight: 0.2 }
  ]
  eq(counts(largestRemainder(1, uneven)), { claude: 1, codex: 0, antigravity: 0 }, 'one task to the biggest')
  eq(counts(largestRemainder(7, uneven)), { claude: 4, codex: 2, antigravity: 1 }, '3.5/2.1/1.4 → 4/2/1')
  for (let n = 0; n <= 50; n++) {
    const sum = [...largestRemainder(n, uneven).values()].reduce((a, b) => a + b, 0)
    if (sum !== n) eq(sum, n, `sum for n=${n}`)
  }
  eq(counts(largestRemainder(5, [{ agent: 'claude', weight: 0 }])), { claude: 0 }, 'zero weight gets nothing')
}

// Windows that have reset count as unused.
{
  eq(effectiveUsed({ usedPercent: 80, resetsAt: 1000 }, 2000), 0, 'reset window')
  eq(effectiveUsed({ usedPercent: 80, resetsAt: 3000 }, 2000), 80, 'live window')
  eq(effectiveUsed({ usedPercent: 80, resetsAt: null }, 2000), 80, 'no reset time')
  eq(effectiveUsed(null, 2000), null, 'unknown')
}

// Auto-dispatch picks the agent furthest below its target share, among those free right now.
{
  const shares = computeShares([agent('claude', 90, 0), agent('codex', 10, 0)], 5) // 0.1 / 0.9
  eq(pickAgent(shares, {}, ['claude', 'codex']), 'codex', 'first task to the biggest share')
  eq(pickAgent(shares, {}, ['claude']), 'claude', 'an idle agent may start')
  eq(pickAgent(shares, { claude: 1, codex: 2 }, ['claude']), null, 'claude over its share waits')
  eq(pickAgent(shares, { claude: 1, codex: 2 }, ['codex']), 'codex', 'codex below its share')
  eq(pickAgent(shares, { claude: 0, codex: 9 }, ['claude', 'codex']), 'claude', 'claude due after 9 codex')
  const limitHit = computeShares([agent('claude', 90, 0, { rejected: true }), agent('codex', 10, 0)], 5)
  eq(pickAgent(limitHit, { claude: 5, codex: 0 }, ['claude', 'codex']), 'codex', 'rejected agent drops to 0')
  eq(pickAgent(limitHit, {}, ['claude']), null, 'only a rejected agent free: nothing')
}

console.log(`${passed} passed, ${failed} failed`)
if (failed > 0) throw new Error(`${failed} allocation test(s) failed`)

test('distribution names default and secondary Codex accounts and totals the planned units', (t) => {
  const { setup, inspect } = quotaScenario(t)
  const cards = setup(3, 'codex')
  const quota = useQuota.getInitialState()
  quota.settings = { ...quota.settings, useSizes: true,
    taskSizes: { [cards[0].id]: 'L', [cards[1].id]: 'M', [cards[2].id]: 'S' } }
  useQuota.setState(quota)
  const { html } = inspect()
  assert.match(html, /Planned account · Profile A/)
  assert.match(html, /Planned account · Profile B/)
  assert.match(html, /Profile A · 1 task · 4 units/)
  assert.match(html, /Profile B · 2 tasks · 3 units/)
})

test('account change appears on the matching receipt only, and the reset wait is visible', (t) => {
  const { setup, inspect, dispatch } = quotaScenario(t)
  const [card] = setup(1, 'codex')
  card.status = 'in_progress'
  card.delivery = { state: 'submitted', paneId: 'first', accountId: 'A', attemptId: 'sent' }
  dispatch.targets = { ['w:' + card.id]: { expectedId: 'B', attemptId: 'sent' } }
  dispatch.defaults = { ['w:' + card.id]: { accountId: 'A', attemptId: 'sent' } }
  const quota = useQuota.getInitialState()
  quota.resetWaits = [{ agent: 'codex', accountId: 'B', label: 'Profile B', resetAt: Date.now() - 10,
    reason: 'Still exhausted after reset', retryAt: Date.now() + 10000, delay: 10000, windows: ['weekly'] }]
  useQuota.setState(quota)
  const { html } = inspect()
  const allThree = /Default account · Profile A · Planned account · Profile B · Sent to · Profile A/
  assert.match(html, allThree)
  assert.match(html, /Codex · Profile B · Still exhausted after reset · Retry at/)
  card.status = 'review'
  const history = inspect()
  assert.match(history.html, allThree, 'a finished card still names all three accounts')
  const { codex } = quota.readings!
  quota.readings!.codex = { ...codex, account: { ...codex.account!, id: 'B', label: 'Profile B' } }
  for (const status of ['in_progress', 'review'] as const) {
    card.status = status
    assert.match(inspect().html, allThree, 'the default account is the one at the time of sending')
  }
  quota.readings!.codex = codex
  card.status = 'review'
  assert.equal(history.assignments.has(card.id), false)
  quota.readings!.codexAccounts = [quota.readings!.codex as CodexAccountQuota]
  for (const status of ['in_progress', 'review'] as const) {
    card.status = status
    assert.match(inspect().html, /Planned account · B \(removed account\) · Sent to · Profile A/)
  }
  card.delivery.attemptId = 'new'
  assert.doesNotMatch(inspect().html, /Planned account · (Profile B|B \(removed account\))/)
})

test('Refresh distinguishes an error with old values from a failed first read', (t) => {
  const { setup, inspect } = quotaScenario(t)
  setup(1, 'codex')
  const quota = useQuota.getInitialState()
  quota.checkedAt = 123000
  quota.readError = 'offline'
  const html = inspect().html
  assert.match(html, /Refresh[\s\S]*role="alert"[\s\S]*offline/)
  assert.match(html, /Last successful read/)
  assert.ok(html.includes(new Date(quota.checkedAt).toLocaleTimeString()))
  assert.match(html, /old values/i)
  quota.checkedAt = null
  quota.readings = null
  assert.match(inspect().html, /Could not read limits/)
  assert.doesNotMatch(inspect().html, /No agent usage to show yet/)
})

test('an unreadable Claude reset explains the Run plan exception for a queued card', (t) => {
  const { setup, inspect, dispatch } = quotaScenario(t)
  const [card] = setup(1, 'claude')
  const quota = useQuota.getInitialState()
  const resetAt = Date.now() - 500
  quota.resetWaits = [{ agent: 'claude', accountId: 'C', resetAt, permit: 'this-reset', windows: ['weekly'],
    reason: 'No fresh limits after reset', retryAt: resetAt + 10000, delay: 10000 }]
  useQuota.setState(quota)
  dispatch.queue = [{ workspaceId: 'w', taskId: card.id, agent: 'claude' }]
  const { html } = inspect()
  assert.match(html, /Limits could not be read.*Auto-dispatch waits.*Run plan/)
  assert.match(html, /<button class="btn btn--primary qt-btn">[^]*?Run plan/)
})
