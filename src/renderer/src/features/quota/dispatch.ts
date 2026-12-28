import { create } from 'zustand'
import { QUOTA_AGENTS, type QuotaAgent } from '@shared/features/quota'
import { MAX_PANES, type AgentKind, type Task, type Workspace } from '@shared/types'
import { useStore } from '../../store'
import { allocate, assignAccounts, type AccountCapacity, computeShares, hasLaunchRoom, pickAgent, SIZE_UNITS, type Plan } from './allocate'
import { addLog, agentInputs, codexInput, AGENT_NAMES, checkResets, refresh, runPermit, useQuota, waitingForFirstRead, waitingForReset } from './store'
import { blockedReason, taskPrompt } from '@shared/task-policy'
import { confirmSubmission, taskPaneBusy } from '../tasks/execution'

/**
 * Hands To do tasks to agent panes: Run plan queues each task for its planned agent, and
 * auto-dispatch keeps feeding whichever agent is furthest below its share. Driven entirely by
 * the app store (panes, statuses, tasks) and window.api.pty, from module-level subscriptions,
 * so it keeps working while the Quota view is closed.
 */

interface Intent {
  manual?: boolean
  auto?: boolean
  permit?: string
}

interface QueueItem extends Intent {
  workspaceId: string
  taskId: string
  agent: QuotaAgent
  accountId?: string
}

interface Launch extends QueueItem {
  at: number
  targetPaneId?: string
}

interface DispatchState {
  /** Planned tasks waiting for a pane or a fresh limit reading. */
  queue: QueueItem[]
  /** Panes launched for a task, waiting to leave 'starting'; keyed by pane id. */
  launching: Record<string, Launch>
  /** Units handed to each agent since auto-dispatch was switched on, for its target ratio. */
  dispatched: Record<string, Partial<Record<QuotaAgent, number>>>
  preparing: Record<string, Launch>
  accountUnits: Record<string, Map<string, number>>
  /** The original expectation is for reset holds and comparing receipts, never a routing override. */
  targets?: Record<string, { attemptId?: string; expectedId: string }>
  /** Default account when a card was sent. It may change later. */
  defaults?: Record<string, { attemptId: string; accountId: string }>
}

export const useDispatch = create<DispatchState>(() => ({ queue: [], launching: {}, dispatched: {}, accountUnits: {}, preparing: {}, targets: {} }))
const taskKey = (workspaceId: string, taskId: string): string => `${workspaceId}:${taskId}`

/** Quota-bearing agent kind of a pane. */
export function paneRole(agent: AgentKind): QuotaAgent | null {
  return (QUOTA_AGENTS as AgentKind[]).includes(agent) ? (agent as QuotaAgent) : null
}

const unitsOf = (taskId: string): number => {
  const { useSizes, taskSizes } = useQuota.getState().settings
  return useSizes ? SIZE_UNITS[taskSizes[taskId] ?? 'M'] : 1
}

export function todoTasks(w: Workspace): Task[] {
  return w.tasks.filter((t) => t.status === 'todo')
}

function pendingDelivery(task: Task): boolean {
  return task.delivery?.state === 'sending' || task.delivery?.state === 'unknown'
}

function pending(task: Task): boolean {
  return pendingDelivery(task) || task.verification?.status === 'running'
}

export function readyTasks(w: Workspace): Task[] {
  return todoTasks(w).filter((t) => !pending(t) && !blockedReason(w, t) && !t.runError && !t.worktree?.mergedCommit)
}

/** The split for a workspace's To do list from current quota, before user overrides. */
export function planFor(w: Workspace, now = Date.now(), explicit = false): Plan {
  const q = useQuota.getState()
  const tasks = readyTasks(w).map((t) => ({ id: t.id, size: q.settings.taskSizes[t.id] }))
  const { inputs, accounts } = workspaceInputs(w, now, explicit || undefined)
  const plan = allocate(tasks, inputs, {
    reservePercent: q.settings.reservePercent,
    useSizes: q.settings.useSizes
  })
  plan.codexAccounts = accounts
  // Balance against actual work. A sending card leaves readyTasks before its receipt arrives.
  const auto = q.settings.autoDispatch[w.id]
  const committed = new Map(auto ? useDispatch.getState().accountUnits[w.id] : undefined)
  if (auto) {
    for (const { id, delivery } of w.tasks) {
      if (delivery?.state !== 'sending' || !delivery.accountId ||
          !w.panes.some((p) => p.id === delivery.paneId && p.agent === 'codex')) continue
      committed.set(delivery.accountId, (committed.get(delivery.accountId) ?? 0) + unitsOf(id))
    }
  }
  plan.accountIds = assignAccounts(tasks.filter((t) => assignedAgent(plan, t.id) === 'codex')
    .map((t) => ({ id: t.id, units: unitsOf(t.id) })), accounts, committed)
  return plan
}

/** Where each task would go: the user's override, else the plan's pick. */
export function assignedAgent(plan: Plan, taskId: string): QuotaAgent | null {
  const agent = useQuota.getState().settings.overrides[taskId] ?? plan.assignments.get(taskId) ?? null
  return plan.shares.some((s) => s.agent === agent && !s.reason) ? agent : null
}

function busyPaneIds(w: Workspace, includeLaunches = true): Set<string> {
  // Swarm panes remain dedicated even while quiet or after relaying stops: their
  // CLIs still hold the mission. Keep them in panesOf so they also consume quota slots.
  const busy = new Set(w.panes.filter((p) => p.swarmId || taskPaneBusy(w, p.id)).map((p) => p.id))
  for (const task of w.tasks) if (pendingDelivery(task) && task.delivery) busy.add(task.delivery.paneId)
  if (includeLaunches) {
    for (const id of Object.keys(useDispatch.getState().launching)) busy.add(id)
  }
  for (const item of Object.values(useDispatch.getState().preparing)) {
    // Reserve an idle slot during preparation; another dispatch must not restart it.
    const id = item.targetPaneId
    if (id) busy.add(id)
  }
  return busy
}

/** Panes working as this agent. */
function panesOf(w: Workspace, agent: QuotaAgent): string[] {
  return w.panes
    .filter((p) => paneRole(p.agent) === agent)
    .map((p) => p.id)
}

function eligibleAccount(id: string | undefined, now = Date.now()): boolean {
  const q = useQuota.getState()
  return !computeShares([codexInput(q, now, id)], q.settings.reservePercent)[0].reason
}

// Only the configured default can start a fresh session. A different profile
// is available through its own workspace pane, never just because it is saved.
function workspaceInputs(w: Workspace, now: number, permit?: string | true) {
  const q = useQuota.getState()
  const preferred = q.readings?.codex.account?.id
  const { statuses } = useStore.getState()
  const pinned = w.panes.filter((p) => p.agent === 'codex' && !p.swarmId && statuses[p.id] !== 'exited')
  const busy = busyPaneIds(w)
  const idle = new Set(pinned.filter((p) => !busy.has(p.id) && statuses[p.id] === 'idle').map((p) => p.accountId))
  const accounts: AccountCapacity[] = []
  const ids = new Set(pinned.map((p) => p.accountId))
  if (canLaunch(w, 'codex', now)) ids.add(preferred)
  for (const id of ids) {
    const [share] = computeShares([codexInput(q, now, id)], q.settings.reservePercent)
    if (!share.reason) accounts.push({ id, headroom: share.headroom, idle: idle.has(id) })
  }
  // Busy accounts retain their full share. Idle slots only affect dispatch.
  accounts.sort((a, b) =>
    b.headroom - a.headroom || Number(b.id === preferred) - Number(a.id === preferred) ||
    ((a.id ?? '') < (b.id ?? '') ? -1 : 1))
  const codex = codexInput(q, now, accounts.length ? accounts[0].id : preferred)
  if (!accounts.length && preferred && !ids.has(preferred)) {
    codex.fiveHourUsed = null
    codex.weeklyUsed = null
  }
  const inputs = agentInputs(q, now, permit).map((input) => input.agent === 'codex' ? codex : input)
  return { inputs, accounts }
}

function activeCount(w: Workspace, agent: QuotaAgent, except?: string): number {
  const { statuses } = useStore.getState()
  // When promoting a reservation, other idle launches are waiting their turn.
  // The first promotion sets sending synchronously, even if the cap just shrank.
  const busy = busyPaneIds(w, except === undefined)
  return panesOf(w, agent).filter((id) => id !== except && statuses[id] !== 'exited' &&
    (busy.has(id) || statuses[id] !== 'idle')).length
}

function reachable(w: Workspace, id: string): boolean {
  return (id === useQuota.getState().readings?.codex.account?.id && launchRoom(w, 'codex')) ||
    w.panes.some((p) => p.agent === 'codex' && p.accountId === id && !p.swarmId && useStore.getState().statuses[p.id] !== 'exited')
}

function freePane(w: Workspace, agent: QuotaAgent, preferred?: string): string | null {
  const { statuses } = useStore.getState()
  const busy = busyPaneIds(w)
  if (activeCount(w, agent) >= useQuota.getState().settings.maxParallel) return null
  const idle = w.panes.filter((p) => p.agent === agent && statuses[p.id] === 'idle' && !busy.has(p.id) &&
    (agent !== 'codex' || eligibleAccount(p.accountId)))
  if (agent !== 'codex') return idle[0]?.id ?? null
  const id = preferred ?? workspaceInputs(w, Date.now()).accounts.find((a) => a.idle)?.id
  return idle.find((p) => p.accountId === id)?.id ?? null
}

function canLaunch(w: Workspace, agent: QuotaAgent, now = Date.now()): boolean {
  return launchRoom(w, agent) && (agent !== 'codex' || eligibleAccount(useQuota.getState().readings?.codex.account?.id, now))
}

function launchRoom(w: Workspace, agent: QuotaAgent): boolean {
  const pending = Object.values(useDispatch.getState().preparing).filter((p) => p.workspaceId === w.id && !p.targetPaneId)
  return hasLaunchRoom(w.panes, useStore.getState().statuses, pending.map((p) => p.agent), agent, useQuota.getState().settings.maxParallel)
}

/** Agents that could start a task in this workspace right now. */
function readyAgents(w: Workspace): QuotaAgent[] {
  return QUOTA_AGENTS.filter((a) => freePane(w, a) !== null || canLaunch(w, a))
}

function allowed(agent: QuotaAgent, taskId: string, accountId?: string, permit?: string): boolean {
  const q = useQuota.getState()
  const override = q.settings.overrides[taskId]
  if (override && override !== agent) return false
  if (agent === 'codex') return eligibleAccount(accountId)
  return computeShares(agentInputs(q, Date.now(), permit), q.settings.reservePercent)
    .some((s) => s.agent === agent && !s.reason)
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out')), timeoutMs)
    })])
  } finally {
    clearTimeout(timer)
  }
}

// Only before submitTask: a clock crossing can revoke a reservation while
// storage or Git is pending. Keep the task queued without an uncertain send.
function stopped(workspaceId: string, intent: Intent): boolean {
  return !!intent.auto && !useQuota.getState().settings.autoDispatch[workspaceId]
}

function requeue(item: QueueItem): void {
  useDispatch.setState((s) => ({ queue: [...s.queue, item] }))
}

async function send(w: Workspace, paneId: string, task: Task, agent: QuotaAgent | null, intent: Intent = {}): Promise<void> {
  const pane = w.panes.find((p) => p.id === paneId)
  if (!pane || pending(task) || blockedReason(w, task)) return
  const { accountId, cwd, agent: paneAgent } = pane
  const attemptId = crypto.randomUUID()
  const delivery = { attemptId, paneId, accountId }
  const { manual, permit } = intent
  const prompt = taskPrompt(task)
  const { updateTask } = useStore.getState()
  const sending = { ...delivery, state: 'sending' as const }
  updateTask(w.id, task.id, { paneId, delivery: sending, verification: undefined, runError: undefined })

  function snapshot() {
    const store = useStore.getState()
    const latest = store.workspaces.find((x) => x.id === w.id)
    const current = latest?.tasks.find((t) => t.id === task.id)
    const target = latest?.panes.find((p) => p.id === paneId)
    const owned = current?.delivery?.attemptId === attemptId && current.delivery.state === 'sending'
    const valid = owned && current.delivery?.accountId === accountId && latest && latest.path === w.path && current.status === 'todo' &&
      current.paneId === paneId && current.delivery?.paneId === paneId && !current.runError &&
      !blockedReason(latest, current) && taskPrompt(current) === prompt && !current.worktree?.mergedCommit &&
      current.worktree?.path === task.worktree?.path && target && !target.swarmId &&
      target.agent === paneAgent && target.accountId === accountId && target.cwd === cwd &&
      (!current.isolated || (!!current.worktree && target.cwd === current.worktree.path)) &&
      store.statuses[paneId] !== 'exited' && !!store.statuses[paneId]
    return { owned, valid, latest }
  }

  function fail(state: 'failed' | 'unknown', runError: string): void {
    if (!snapshot().owned) return
    updateTask(w.id, task.id, { delivery: { ...delivery, state }, runError })
    addLog(`"${task.title}": ${runError}`)
  }

  const uncertain = 'Submission uncertain. Check the original terminal and reconcile this attempt before retrying.'
  try {
    // Let the app's persistence microtask enqueue the sending record before the IPC barrier.
    await Promise.resolve()
    await withTimeout(window.api.store.checkpoint(), 30_000)
  } catch {
    return fail('failed', 'Could not save the submission attempt. Task was not sent. Check storage and retry.')
  }
  try {
    const { owned, valid, latest } = snapshot()
    if (owned && stopped(w.id, intent)) {
      updateTask(w.id, task.id, { delivery: undefined, paneId: task.paneId })
      return
    }
    if (valid && !manual && agent && waitingForReset(useQuota.getState(), agent, Date.now(), accountId, permit)) {
      requeue({ ...intent, workspaceId: w.id, taskId: task.id, agent, accountId })
      updateTask(w.id, task.id, { delivery: undefined, paneId: task.paneId })
      pump()
      return
    }
    if (!valid || !latest || useStore.getState().statuses[paneId] !== 'idle' ||
        taskPaneBusy({ ...latest, tasks: latest.tasks.filter((t) => t.id !== task.id) }, paneId) ||
        (!manual && agent && (!allowed(agent, task.id, accountId, permit) ||
          activeCount(latest, agent, paneId) >= useQuota.getState().settings.maxParallel))) {
      fail('failed', 'Task, pane or quota changed before submission. Check the target and retry.')
      return
    }
    const key = taskKey(w.id, task.id)
    const expected = useDispatch.getState().targets?.[key]
    if (expected && !expected.attemptId) {
      const targets = { ...useDispatch.getState().targets }
      if (manual || agent !== 'codex' || expected.expectedId === accountId) delete targets[key]
      else targets[key] = { ...expected, attemptId }
      useDispatch.setState({ targets })
    }
    const defaultId = useQuota.getState().readings?.[pane.agent as QuotaAgent]?.account?.id
    if (defaultId) useDispatch.setState((s) => ({ defaults: { ...s.defaults, [key]: { attemptId, accountId: defaultId } } }))
    // Main allows 60 seconds for Enter. Leave time for its receipt to cross IPC.
    const receipt = await withTimeout(window.api.pty.submitTask(paneId, prompt, attemptId, accountId), 65_000)
    if (receipt.attemptId !== attemptId) return fail('unknown', uncertain)
    if (receipt.submitted === false) return fail('failed', 'Task was not submitted. Check the pane and retry.')
    if (receipt.submitted !== true || !snapshot().valid) return fail('unknown', uncertain)
    confirmSubmission(w.id, task.id, sending)
    if (agent) count(w.id, agent, task.id, accountId)
    addLog(`Sent "${task.title}" to ${agent ? AGENT_NAMES[agent] : pane.agent} (pane ${w.panes.indexOf(pane) + 1})`)
  } catch {
    fail('unknown', uncertain)
  }
}

/** Starts a pane for the agent without pulling the user away from the view they are on. */
function launch(w: Workspace, agent: QuotaAgent, taskId: string, intent: Intent): boolean {
  const store = useStore.getState()
  const view = store.view
  const task = w.tasks.find((t) => t.id === taskId)!
  const accountId = agent === 'codex' ? useQuota.getState().readings?.codex.account?.id : undefined
  if (store.launchAgents(w.id, [agent], { accountId, ...(task.isolated && task.worktree ? { cwd: task.worktree.path, taskId } : {}) }) === 0) return false
  if (view !== 'agents') useStore.getState().setView(view)
  const updated = useStore.getState().workspaces.find((x) => x.id === w.id)
  const pane = updated?.panes[updated.panes.length - 1]
  if (!pane) return false
  useDispatch.setState((s) => ({
    launching: { ...s.launching, [pane.id]: { ...intent, workspaceId: w.id, taskId, agent, accountId, at: Date.now() } }
  }))
  addLog(`Starting a ${AGENT_NAMES[agent]} pane for "${taskTitle(w, taskId)}"`)
  return true
}

const taskTitle = (w: Workspace, taskId: string): string => w.tasks.find((t) => t.id === taskId)?.title ?? 'task'

/** Sends a task now, or launches a pane for it. False when the agent has no room right now. */
function dispatch(w: Workspace, task: Task, agent: QuotaAgent, preferred: string | undefined, intent: Intent): boolean {
  if (stopped(w.id, intent)) return false
  const pane = freePane(w, agent, preferred)
  if (!pane && agent === 'codex' && preferred && preferred !== useQuota.getState().readings?.codex.account?.id) return false
  if (task.isolated) return prepareIsolated(w, task, agent, pane ?? undefined, intent)
  if (pane) {
    const target = w.panes.find((p) => p.id === pane)!
    if (target.cwd && target.cwd !== w.path) {
      const id = useStore.getState().prepareTaskPane(w.id, pane, w.path, task.id)
      useDispatch.setState((s) => ({ launching: { ...s.launching, [id]: { ...intent, workspaceId: w.id, taskId: task.id, agent, accountId: target.accountId, at: Date.now() } } }))
      return true
    }
    void send(w, pane, task, agent, intent)
    return true
  }
  return canLaunch(w, agent) && launch(w, agent, task.id, intent)
}

/** Preparation is reserved before the first await, keeping quota dispatch and manual sends exclusive. */
function prepareIsolated(w: Workspace, task: Task, agent: QuotaAgent, targetPaneId?: string, intent: Intent = {}): boolean {
  if (!targetPaneId && !canLaunch(w, agent)) return false
  const key = taskKey(w.id, task.id)
  if (useDispatch.getState().preparing[key]) return false
  const accountId = targetPaneId ? w.panes.find((p) => p.id === targetPaneId)?.accountId :
    agent === 'codex' ? useQuota.getState().readings?.codex.account?.id : undefined
  const { manual, permit } = intent
  const reservation: Launch = { ...intent, workspaceId: w.id, taskId: task.id, agent, at: Date.now(), targetPaneId, accountId }
  useDispatch.setState((s) => ({ preparing: { ...s.preparing, [key]: reservation } }))
  void (async () => {
    let launching = false
    let prepared = false
    try {
      const prerequisite = w.tasks.find((t) => task.dependsOn?.includes(t.id) && !t.isolated && !t.worktree)
      const worktree = await window.api.tasks.prepare(w.path, task.id, task.worktree, prerequisite?.title)
      prepared = true
      // A cancelled preparation must not overwrite a newer checkout.
      const workspace = useStore.getState().workspaces.find((x) => x.id === w.id)
      const before = workspace?.tasks.find((t) => t.id === task.id)
      if (!before?.isolated || workspace?.path !== w.path || before.worktree !== task.worktree) return
      const owner = useDispatch.getState().preparing[key]
      if ((owner && owner !== reservation) || pending(before) || before.status !== 'todo') return
      useStore.getState().updateTask(w.id, task.id, { worktree })
      if (useDispatch.getState().preparing[key] !== reservation || stopped(w.id, intent)) return
      const latest = useStore.getState().workspaces.find((x) => x.id === w.id)
      const current = latest?.tasks.find((t) => t.id === task.id)
      if (!latest || !current || current.status !== 'todo' || blockedReason(latest, current)) return
      if (!current.isolated || current.worktree?.mergedCommit || current.runError || pending(current) || latest.path !== w.path ||
        (!targetPaneId && agent === 'codex' && accountId !== useQuota.getState().readings?.codex.account?.id)) {
        throw new Error('Task, account or quota changed. Review the plan and retry.')
      }
      const target = targetPaneId && latest.panes.find((p) => p.id === targetPaneId)
      if (target && (target.accountId !== accountId || target.agent !== agent)) throw new Error('Pane account changed. Review and retry.')
      if (target && target.swarmId) throw new Error('The selected pane belongs to a swarm. Choose another pane.')
      if (targetPaneId && !manual && activeCount(latest, agent, targetPaneId) >= useQuota.getState().settings.maxParallel) {
        throw new Error('No free agent slot. Retry when a pane is available.')
      }
      if (targetPaneId && (!target || useStore.getState().statuses[targetPaneId] !== 'idle' || taskPaneBusy(latest, targetPaneId))) {
        throw new Error('The selected pane became busy. Retry when it is idle.')
      }
      if (!manual && waitingForReset(useQuota.getState(), agent, Date.now(), accountId, permit)) {
        requeue({ ...intent, workspaceId: w.id, taskId: task.id, agent, accountId })
        return
      }
      if (!manual && !allowed(agent, task.id, accountId, permit)) throw new Error('Task, account or quota changed. Review the plan and retry.')
      // Remove the preparation reservation before checking capacity / launching.
      useDispatch.setState((s) => { const preparing = { ...s.preparing }; delete preparing[key]; return { preparing } })
      launching = true
      if (target) {
        const paneId = useStore.getState().prepareTaskPane(w.id, target.id, worktree.path, task.id)
        useDispatch.setState((s) => ({ launching: { ...s.launching, [paneId]: { ...intent, workspaceId: w.id, taskId: task.id, agent, accountId, at: Date.now() } } }))
      } else if (canLaunch(latest, agent)) {
        if (!launch(latest, agent, task.id, intent)) throw new Error('Could not start an agent pane. Retry when a pane is available.')
      }
      else throw new Error('No free agent slot. Retry when a pane is available.')
    } catch (error) {
      if (!launching && useDispatch.getState().preparing[key] !== reservation) return
      const detail = error instanceof Error ? error.message : String(error)
      const message = prepared || detail.startsWith('Commit the changes from ') ? detail : `Could not prepare task worktree: ${detail} Fix Git and retry, or edit the task to disable separate worktree isolation.`
      useStore.getState().updateTask(w.id, task.id, { runError: message })
      addLog(`Could not start "${task.title}": ${message}`)
    } finally {
      if (useDispatch.getState().preparing[key] === reservation) {
        useDispatch.setState((s) => { const preparing = { ...s.preparing }; delete preparing[key]; return { preparing } })
      }
      pump()
    }
  })()
  return true
}

/** Manual board sends obey the same dependencies and isolation rules as auto-dispatch. */
export function sendTaskToPane(workspaceId: string, taskId: string, paneId: string): void {
  const w = useStore.getState().workspaces.find((w) => w.id === workspaceId)
  const task = w?.tasks.find((t) => t.id === taskId)
  const pane = w?.panes.find((p) => p.id === paneId)
  if (!w || !task || !pane) throw new Error('Task or pane no longer exists.')
  if (pane.swarmId) throw new Error('This pane is reserved for a swarm. Choose another pane.')
  const reason = blockedReason(w, task)
  if (reason) throw new Error(reason)
  if (task.status === 'in_progress' || task.verification?.status === 'running') throw new Error('This task is already running.')
  if (pending(task)) throw new Error('Check the previous submission before retrying.')
  if (useStore.getState().statuses[paneId] !== 'idle' || busyPaneIds(w).has(paneId)) throw new Error('Choose an idle pane without an active task.')
  if (reserved().has(task.id)) throw new Error('This task is already queued or starting.')
  if (task.worktree?.mergedCommit) throw new Error('This task was already merged. Create a new task for further changes.')
  const agent = paneRole(pane.agent)
  if (!agent && task.isolated) throw new Error('Choose a coding agent for an isolated task.')
  useStore.getState().updateTask(w.id, task.id, { runError: undefined, verification: undefined })
  useStore.getState().moveTask(w.id, task.id, 'todo')
  const latest = useStore.getState().workspaces.find((x) => x.id === w.id)!
  if (task.isolated) prepareIsolated(latest, latest.tasks.find((t) => t.id === task.id)!, agent!, paneId, { manual: true })
  else {
    if (pane.cwd && pane.cwd !== w.path && agent) {
      const id = useStore.getState().prepareTaskPane(w.id, paneId, w.path, task.id)
      useDispatch.setState((s) => ({ launching: { ...s.launching, [id]: { workspaceId: w.id, taskId: task.id, agent, accountId: pane.accountId, at: Date.now(), manual: true } } }))
      return
    }
    void send(latest, paneId, latest.tasks.find((t) => t.id === task.id)!, agent, { manual: true })
  }
}

function reserved(): Set<string> {
  const { queue, launching } = useDispatch.getState()
  return new Set([...queue.map((q) => q.taskId), ...Object.values(launching).map((l) => l.taskId), ...Object.values(useDispatch.getState().preparing).map((p) => p.taskId)])
}

/** Queues every planned To do task of the workspace and starts as many as fit now. */
export function runPlan(w: Workspace): number {
  const latest = useStore.getState().workspaces.find((x) => x.id === w.id)
  if (!latest) return 0
  const now = Date.now()
  const plan = planFor(latest, now, true)
  const taken = reserved()
  const { queue, targets } = useDispatch.getState()
  const waiting = new Map(queue.filter((i) => i.workspaceId === w.id).map((i) => [i.taskId, i]))
  const next = { ...targets }
  const items: QueueItem[] = []
  for (const t of readyTasks(latest)) {
    const queued = waiting.get(t.id)
    const agent = queued?.agent ?? assignedAgent(plan, t.id)
    if (!agent) continue
    const permit = runPermit(useQuota.getState(), agent, now)
    if (taken.has(t.id) && !(queued && permit && queued.permit !== permit)) continue
    const accountId = plan.accountIds?.get(t.id)
    if (accountId) next[taskKey(w.id, t.id)] = { expectedId: accountId }
    items.push({ workspaceId: w.id, taskId: t.id, agent, accountId, permit })
  }
  if (items.length > 0) {
    const replaced = new Set(items.map((i) => i.taskId))
    useDispatch.setState({ targets: next, queue: [...queue.filter((i) => i.workspaceId !== w.id || !replaced.has(i.taskId)), ...items] })
    addLog(`Run plan: ${items.length} task${items.length === 1 ? '' : 's'} queued`)
  }
  pump()
  return items.length
}

export function cancelQueue(workspaceId: string, autoOnly = false): void {
  const keep = (item: QueueItem): boolean => item.workspaceId !== workspaceId || (autoOnly && !item.auto)
  useDispatch.setState((s) => ({
    queue: s.queue.filter(keep),
    launching: Object.fromEntries(Object.entries(s.launching).filter(([, l]) => keep(l))),
    preparing: Object.fromEntries(Object.entries(s.preparing).filter(([, l]) => keep(l)))
  }))
}

export function setAutoDispatch(workspaceId: string, on: boolean): void {
  const { settings } = useQuota.getState()
  const workspace = useStore.getState().workspaces.find((w) => w.id === workspaceId)
  if (on && workspace) {
    useDispatch.setState((s) => ({
      dispatched: { ...s.dispatched, [workspaceId]: {} },
      accountUnits: { ...s.accountUnits, [workspaceId]: new Map() }
    }))
    rememberPlan(workspace, true)
  }
  const autoDispatch = { ...settings.autoDispatch, [workspaceId]: on }
  useQuota.setState({ settings: { ...settings, autoDispatch } })
  window.api.quota.saveSettings({ ...settings, autoDispatch })
  if (!on) cancelQueue(workspaceId, true)
  if (on) {
    addLog('Auto-dispatch on')
    if (!checkResets(Date.now(), pump)) void refresh().then(pump)
  } else addLog('Auto-dispatch off')
}

let pumping = false

/** One pass over pending launches, the Run plan queue and auto-dispatch. Safe to call any time. */
export function pump(): void {
  if (pumping || !useQuota.getState().settingsLoaded || !useQuota.getState().availability || !useStore.getState().loaded) return
  pumping = true
  try {
    const { queue, launching } = useDispatch.getState()
    if (queue.length || Object.values(launching).some((l) => !l.manual) ||
        Object.values(useQuota.getState().settings.autoDispatch).some(Boolean)) checkResets(Date.now(), pump)
    settleLaunches()
    drainQueue()
    if (!waitingForFirstRead(useQuota.getState())) autoDispatch()
  } finally {
    pumping = false
  }
}

/** A pane launched for a task gets it once it has started and is idle. */
function settleLaunches(): void {
  const { launching } = useDispatch.getState()
  const { workspaces, statuses } = useStore.getState()
  for (const [paneId, l] of Object.entries(launching)) {
    const w = workspaces.find((x) => x.id === l.workspaceId)
    const pane = w?.panes.find((p) => p.id === paneId)
    const task = w?.tasks.find((t) => t.id === l.taskId)
    const status = statuses[paneId]
    const done = (): void =>
      useDispatch.setState((s) => {
        const rest = { ...s.launching }
        delete rest[paneId]
        return { launching: rest }
      })
    if (stopped(l.workspaceId, l)) { done(); continue }
    if (!w || !pane || !task || task.status !== 'todo' || status === 'exited') {
      done()
      if (w && task && (status === 'exited' || !pane)) {
        useStore.getState().updateTask(w!.id, task.id, { runError: 'Agent exited before receiving this task. Restart a pane and retry.' })
        addLog(`The ${AGENT_NAMES[l.agent]} pane exited before it could take "${task.title}"`)
      }
      continue
    }
    if (pane.swarmId) {
      done()
      useStore.getState().updateTask(w.id, task.id, { runError: 'This pane is reserved for a swarm. Send the task to another pane.' })
      continue
    }
    if ((status === 'starting' || !status) && Date.now() - l.at > 120_000) {
      done()
      useStore.getState().updateTask(w.id, task.id, { runError: 'Agent input screen was not recognized. Inspect or restart the pane before retrying.' })
      continue
    }
    if (blockedReason(w, task) || task.runError || task.worktree?.mergedCommit || pending(task)) { done(); continue }
    const q = useQuota.getState()
    if (pane.agent !== l.agent || pane.accountId !== l.accountId) {
      done()
      useStore.getState().updateTask(w.id, task.id, { runError: 'Pane account changed. Review and retry.' })
      continue
    }
    if (!l.manual && !allowed(l.agent, task.id, l.accountId, l.permit)) {
      done()
      requeue({ workspaceId: w.id, taskId: task.id, agent: l.agent, accountId: l.accountId, auto: l.auto, permit: l.permit })
      continue
    }
    // 'waiting' at startup is a question such as "trust this folder?"; a prompt must not answer it.
    if (status !== 'idle') continue
    const latest = useStore.getState().workspaces.find((x) => x.id === w.id)!
    if (!l.manual && activeCount(latest, l.agent, paneId) >= q.settings.maxParallel) continue
    done()
    void send(latest, paneId, task, l.agent, l)
  }
}

function drainQueue(): void {
  const q = useQuota.getState()
  const keep: QueueItem[] = []
  for (const item of useDispatch.getState().queue) {
    if (stopped(item.workspaceId, item)) continue
    // Fresh each time: the previous send changed tasks and maybe panes.
    const w = useStore.getState().workspaces.find((x) => x.id === item.workspaceId)
    const task = w?.tasks.find((t) => t.id === item.taskId)
    if (!w || !task || task.status !== 'todo') continue
    if (pendingDelivery(task) || task.runError || task.worktree?.mergedCommit) continue
    if (task.verification?.status === 'running' || blockedReason(w, task)) { keep.push(item); continue }
    const { inputs, accounts } = workspaceInputs(w, Date.now(), item.permit)
    const shares = computeShares(inputs, q.settings.reservePercent)
    const unavailable = new Set(shares.filter((s) => s.reason).map((s) => s.agent))
    let agent = q.settings.overrides[task.id] ?? item.agent
    if ((agent !== 'codex' || !item.accountId || reachable(w, item.accountId)) &&
        waitingForReset(q, agent, Date.now(), item.accountId, item.permit)) { keep.push(item); continue }
    // An agent that ran out since the plan was made hands its queued work to the others.
    if (unavailable.has(agent)) {
      const next = q.settings.overrides[task.id] ? null : pickAgent(shares, committedUnits(w.id), QUOTA_AGENTS, unitsOf(task.id))
      if (next && next !== agent) {
        addLog(`${AGENT_NAMES[agent]} is out of quota; "${task.title}" moves to ${AGENT_NAMES[next]}`)
        agent = next
      }
      if (unavailable.has(agent)) {
        keep.push({ ...item, agent })
        continue
      }
    }
    let accountId = item.accountId
    if (agent === 'codex' && accountId && !accounts.some((a) => a.id === accountId)) {
      const key = taskKey(w.id, task.id)
      const prior = useDispatch.getState().targets?.[key]
      if (!prior || prior.attemptId) {
        useDispatch.setState({ targets: { ...useDispatch.getState().targets, [key]: { expectedId: accountId } } })
      }
      accountId = accounts[0]?.id
    }
    if (!dispatch(w, task, agent, accountId, { auto: item.auto, permit: item.permit })) keep.push({ ...item, agent, accountId })
  }
  useDispatch.setState({ queue: keep })
}

function count(workspaceId: string, agent: QuotaAgent, taskId: string, accountId?: string): void {
  const units = unitsOf(taskId)
  useDispatch.setState(({ dispatched, accountUnits }) => {
    const previous = dispatched[workspaceId]
    if (agent === 'codex' && accountId && useQuota.getState().settings.autoDispatch[workspaceId]) {
      const byId = new Map(accountUnits[workspaceId])
      byId.set(accountId, (byId.get(accountId) ?? 0) + units)
      accountUnits = { ...accountUnits, [workspaceId]: byId }
    }
    return { accountUnits, dispatched: { ...dispatched, [workspaceId]: {
      ...previous, [agent]: (previous?.[agent] ?? 0) + units
    } } }
  })
}

function committedUnits(workspaceId: string): Partial<Record<QuotaAgent, number>> {
  const state = useDispatch.getState()
  const units = { ...state.dispatched[workspaceId] }
  for (const l of Object.values(state.launching)) {
    if (l.workspaceId === workspaceId) units[l.agent] = (units[l.agent] ?? 0) + unitsOf(l.taskId)
  }
  for (const l of Object.values(state.preparing)) {
    if (l.workspaceId === workspaceId) units[l.agent] = (units[l.agent] ?? 0) + unitsOf(l.taskId)
  }
  const workspace = useStore.getState().workspaces.find((w) => w.id === workspaceId)
  for (const task of workspace?.tasks ?? []) {
    if (task.delivery?.state !== 'sending') continue
    const pane = workspace?.panes.find((p) => p.id === task.delivery?.paneId)
    const agent = pane && paneRole(pane.agent)
    if (agent) units[agent] = (units[agent] ?? 0) + unitsOf(task.id)
  }
  return units
}

function rememberPlan(w: Workspace, restart = false): Map<string, string> {
  const planned = planFor(w).accountIds!
  const { targets } = useDispatch.getState()
  let changes: DispatchState['targets']
  const taken = reserved()
  for (const t of readyTasks(w)) {
    if (taken.has(t.id)) continue
    const key = taskKey(w.id, t.id)
    const prior = targets?.[key]
    if (!restart && prior && !prior.attemptId) {
      // A failed reset stays pinned while this workspace can still use the account.
      if (reachable(w, prior.expectedId) && waitingForReset(useQuota.getState(), 'codex', Date.now(), prior.expectedId)) {
        planned.set(t.id, prior.expectedId)
      }
    } else {
      const expectedId = planned.get(t.id)
      if (!expectedId && !prior) continue
      changes ??= { ...targets }
      if (expectedId) changes[key] = { expectedId }
      else delete changes[key]
    }
  }
  if (changes) useDispatch.setState({ targets: changes })
  return planned
}

function autoDispatch(): void {
  const q = useQuota.getState()
  for (const w0 of useStore.getState().workspaces) {
    if (!q.settings.autoDispatch[w0.id]) continue
    const planned = rememberPlan(w0)
    // Each send changes the workspace (task status), so re-read it every round.
    for (let guard = 0; guard < MAX_PANES; guard++) {
      const w = useStore.getState().workspaces.find((x) => x.id === w0.id)
      if (!w) break
      const taken = reserved()
      const { inputs, accounts } = workspaceInputs(w, Date.now())
      const shares = computeShares(inputs, q.settings.reservePercent)
      const ready = readyAgents(w)
      if (!ready.length) break
      const task = readyTasks(w).find((t) => {
        const override = q.settings.overrides[t.id]
        const id = planned.get(t.id)
        if (id && (!override || override === 'codex') && reachable(w, id)) {
          if (waitingForReset(q, 'codex', Date.now(), id)) return false
          if (accounts.some((a) => a.id === id && !a.idle) &&
              (q.readings?.codex.account?.id !== id || !canLaunch(w, 'codex'))) return false
        }
        return !taken.has(t.id) && (!override || (ready.includes(override) && shares.some((s) => s.agent === override && !s.reason)))
      })
      if (!task) break
      const agent = q.settings.overrides[task.id] ?? pickAgent(shares, committedUnits(w.id), ready, unitsOf(task.id))
      const preferred = planned.get(task.id)
      const target = accounts.find((a) => a.id === preferred) ?? accounts.find((a) => a.idle)
      if (!agent || !dispatch(w, task, agent, agent === 'codex' ? target?.id : undefined, { auto: true })) break
    }
  }
}

// ---------- module-level wiring ----------

let started = false
let timer: ReturnType<typeof setTimeout> | undefined

const schedule = (): void => {
  clearTimeout(timer)
  timer = setTimeout(pump, 250)
}

export function startDispatch(): void {
  if (started) return
  started = true
  useStore.subscribe((s, prev) => {
    if (s.statuses !== prev.statuses || s.workspaces !== prev.workspaces || s.loaded !== prev.loaded) schedule()
  })
  useQuota.subscribe((s, prev) => {
    if (s.readings !== prev.readings || s.readError !== prev.readError || s.settings !== prev.settings || s.codexLimitHits !== prev.codexLimitHits || s.limitHits !== prev.limitHits || s.availability !== prev.availability) schedule()
  })
  // Reset times can release a queue even when no pane or reading changes.
  setInterval(pump, 10_000)
}
