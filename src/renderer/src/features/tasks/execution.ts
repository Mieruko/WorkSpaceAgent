import type { AgentStatus, Task, Workspace } from '@shared/types'
import { blockedReason, completionError } from '@shared/task-policy'
import { interruptedDelivery, useStore } from '../../store'

const checking = new Map<string, { token: symbol; cwd: string; workspaceId: string; taskId: string }>()
type Delivery = NonNullable<Task['delivery']>
const TASK_ACTIVITY_MS = 30_000
const TASK_QUIET_MS = 3000
// Only the live sending record can carry evidence across IPC. Failure, replacement
// and hydration drop that object, and nothing about observed output is persisted.
const beforeReceipt = new WeakMap<Delivery, 'working' | 'idle' | 'waiting'>()
const pending = new Map<string, {
  timer: ReturnType<typeof setTimeout>; workspaceId: string; taskId: string; delivery?: Delivery
}>()
const booting = new Set<string>()
const keyOf = (workspaceId: string, taskId: string): string => `${workspaceId}:${taskId}`
const currentTask = (workspaceId: string, taskId: string): Task | undefined =>
  useStore.getState().workspaces.find((w) => w.id === workspaceId)?.tasks.find((t) => t.id === taskId)

/** Both board completion actions must check that shared-checkout evidence is still current. */
export async function completeTask(workspaceId: string, taskId: string): Promise<void> {
  const workspace = useStore.getState().workspaces.find((w) => w.id === workspaceId)
  const task = workspace?.tasks.find((t) => t.id === taskId)
  if (!workspace || !task) return
  const error = completionError(task)
  if (error) throw new Error(error)
  if (!task.isolated && !task.worktree && task.checkCommands?.length) {
    const revision = await window.api.tasks.snapshot(workspace.path)
    const latestWorkspace = useStore.getState().workspaces.find((w) => w.id === workspaceId)
    const latest = latestWorkspace?.tasks.find((t) => t.id === taskId)
    if (!latest) return
    if (latest !== task || latestWorkspace?.path !== workspace.path) throw new Error('Task changed while checking completion. Try again.')
    if (revision !== task.verification?.revision) throw new Error('Files changed after the checks passed. Run checks again.')
  }
  useStore.getState().moveTask(workspaceId, taskId, 'done')
}

export async function verifyTask(workspaceId: string, taskId: string): Promise<void> {
  const workspace = useStore.getState().workspaces.find((w) => w.id === workspaceId)
  const task = workspace?.tasks.find((t) => t.id === taskId)
  if (!task || !workspace || checking.has(keyOf(workspaceId, taskId))) return
  if (task.delivery?.state === 'sending' || task.delivery?.state === 'submitted' || task.delivery?.state === 'unknown') return
  const key = keyOf(workspaceId, taskId)
  cancelPending(key)
  const token = Symbol()
  const cwd = task.worktree?.path ?? workspace.path
  checking.set(key, { token, cwd, workspaceId, taskId })
  // Checking an existing checkout does not authorize resending an interrupted task.
  useStore.getState().updateTask(workspaceId, taskId, {
    verification: { status: 'running', results: [] }, runError: task.status === 'todo' ? task.runError : undefined
  })
  try {
    const verification = await window.api.tasks.verify(cwd, task.checkCommands ?? [], key)
    if (checking.get(key)?.token !== token || !currentTask(workspaceId, taskId)) return
    checking.delete(key)
    useStore.getState().updateTask(workspaceId, taskId, { verification })
    // Failed checks also have evidence to review, but cannot be marked Done or merged.
    if (currentTask(workspaceId, taskId)?.status === 'in_progress') useStore.getState().moveTask(workspaceId, taskId, 'review')
  } catch (error) {
    if (checking.get(key)?.token === token) {
      checking.delete(key)
      useStore.getState().updateTask(workspaceId, taskId, {
        verification: { status: 'failed', results: [], error: error instanceof Error ? error.message : String(error) }
      })
      if (currentTask(workspaceId, taskId)?.status === 'in_progress') useStore.getState().moveTask(workspaceId, taskId, 'review')
    }
  } finally {
    if (checking.get(key)?.token === token) checking.delete(key)
  }
}

function cancelPending(key: string): void {
  clearTimeout(pending.get(key)?.timer)
  pending.delete(key)
}

function cancelChecks(key: string): void {
  const run = checking.get(key)
  if (!run) return
  checking.delete(key)
  void window.api.tasks.cancelVerification(run.cwd, key)
}

/** Start the quiet period only once both the receipt and matching idle have arrived.
 * An Enter without attributable activity eventually needs a human decision. */
function schedule(workspaceId: string, taskId: string, paneId: string, delivery?: Delivery): void {
  const key = keyOf(workspaceId, taskId)
  cancelPending(key)
  const awaitingWork = delivery?.state === 'submitted'
  const timer = setTimeout(() => {
    if (pending.get(key)?.timer !== timer) return
    pending.delete(key)
    const task = currentTask(workspaceId, taskId)
    if (task?.status !== 'in_progress' || task.paneId !== paneId || task.delivery !== delivery) return
    const store = useStore.getState()
    const pane = store.workspaces.find((w) => w.id === workspaceId)?.panes.find((p) => p.id === paneId)
    if (delivery && (awaitingWork || !pane || pane.accountId !== delivery.accountId || store.statuses[paneId] !== 'idle')) {
      store.updateTask(workspaceId, taskId, interruptedDelivery(task))
    } else if (store.statuses[paneId] === 'idle') {
      void verifyTask(workspaceId, taskId)
    }
  }, awaitingWork ? TASK_ACTIVITY_MS : TASK_QUIET_MS)
  timer.unref?.()
  pending.set(key, { timer, workspaceId, taskId, delivery })
}

/** Called only after dispatch validates the positive receipt and its reservation. */
export function confirmSubmission(workspaceId: string, taskId: string, sending: Delivery): void {
  const activity = beforeReceipt.get(sending)
  beforeReceipt.delete(sending)
  const delivery: Delivery = { ...sending, state: activity ? 'running' : 'submitted' }
  // Publish both fields together so a subscriber can never see a dispatchable To do between them.
  useStore.getState().updateTask(workspaceId, taskId, { delivery, status: 'in_progress' })
  if (!activity || activity === 'idle') schedule(workspaceId, taskId, sending.paneId, delivery)
}

/** A quiet terminal is only a signal to check; it is never proof that a task passed. */
export function taskPaneStatus(paneId: string, prev: string | undefined, next: string, attemptId?: string): void {
  if (next === 'starting' || prev === 'starting' || prev === undefined) booting.add(paneId)
  if (next === 'idle' || next === 'exited') booting.delete(paneId)
  const resumed = next === 'working' && !booting.has(paneId)
  for (const w of useStore.getState().workspaces) for (const t of w.tasks) {
    const delivery = t.delivery
    if (delivery?.state === 'sending') {
      if (delivery.paneId !== paneId) continue
      const activity = beforeReceipt.get(delivery)
      if (next === 'exited' || next === 'starting' || (activity && attemptId !== undefined && attemptId !== delivery.attemptId)) {
        beforeReceipt.delete(delivery)
        useStore.getState().updateTask(w.id, t.id, interruptedDelivery(t))
      } else if (resumed && (activity || attemptId === delivery.attemptId)) {
        beforeReceipt.set(delivery, 'working')
      } else if (activity && next === 'waiting') {
        beforeReceipt.set(delivery, 'waiting')
      } else if (activity && activity === prev && next === 'idle') {
        beforeReceipt.set(delivery, 'idle')
      }
      continue
    }
    if (t.paneId !== paneId) continue
    const key = keyOf(w.id, t.id)
    if (delivery && t.status === 'in_progress') {
      const pane = w.panes.find((p) => p.id === paneId)
      if (next === 'starting' || next === 'exited' || (attemptId !== undefined && delivery.attemptId !== attemptId) ||
          delivery.paneId !== paneId || !pane || pane.accountId !== delivery.accountId) {
        cancelPending(key)
        cancelChecks(key)
        useStore.getState().updateTask(w.id, t.id, { verification: undefined, ...interruptedDelivery(t) })
        continue
      }
      if (delivery.state === 'submitted') {
        // Enter can trigger untagged working/idle redraws. Leave the observation
        // timer alone until main confirms sustained work for this exact attempt.
        if (!resumed || attemptId !== delivery.attemptId) continue
        useStore.getState().updateTask(w.id, t.id, { delivery: { ...delivery, state: 'running' } })
      }
    } else if (attemptId !== undefined) {
      // Tagged work belongs to a different card, even if an old review still points at this pane.
      continue
    }
    if (next !== 'idle') cancelPending(key)
    // If this is still the pane's latest task, resumed work invalidates its previous evidence.
    const newerTask = w.tasks.some((other) => other.id !== t.id && other.paneId === paneId && other.updatedAt > t.updatedAt)
    if (resumed && t.status === 'review' && !t.worktree?.mergedCommit && !newerTask) {
      useStore.getState().updateTask(w.id, t.id, { verification: undefined })
      if (!blockedReason(w, t)) useStore.getState().moveTask(w.id, t.id, 'in_progress')
    }
    if (t.status !== 'in_progress' && !(resumed && t.status === 'review' && !newerTask && !t.worktree?.mergedCommit)) continue
    if ((resumed || next === 'waiting') && checking.has(key)) {
      cancelChecks(key)
      useStore.getState().updateTask(w.id, t.id, { verification: undefined })
    }
    if (next === 'idle' && (prev === 'working' || (prev === 'waiting' && delivery?.state === 'running'))) {
      // Brief gaps in streamed output should not start a build or free the dispatch slot.
      schedule(w.id, t.id, paneId, delivery)
    }
    if (next === 'exited') {
      cancelChecks(key)
      useStore.getState().updateTask(w.id, t.id, {
        verification: undefined, runError: 'Agent process exited. Inspect the pane before retrying.', ...interruptedDelivery(t)
      })
    }
  }
}

/** Task bookkeeping must never prevent the terminal's status from being updated. */
export function applyTaskPaneStatus(paneId: string, prev: AgentStatus | undefined, next: AgentStatus, attemptId?: string): void {
  try { taskPaneStatus(paneId, prev, next, attemptId) }
  catch (error) { console.error('Could not update task execution:', error) }
  finally { useStore.getState().setStatus(paneId, next) }
}

export function returnTaskToTodo(workspaceId: string, taskId: string): void {
  const task = currentTask(workspaceId, taskId)
  if (!task || task.status !== 'in_progress') return
  const key = keyOf(workspaceId, taskId)
  cancelPending(key)
  cancelChecks(key)
  if (task.paneId && ['starting', 'working', 'waiting'].includes(useStore.getState().statuses[task.paneId])) {
    window.api.pty.write(task.paneId, '\x03')
  }
  useStore.getState().updateTask(workspaceId, taskId, {
    status: 'todo', paneId: undefined, verification: undefined, delivery: undefined,
    runError: 'Task stopped manually. Send it to an idle agent to retry.'
  })
}

/** Only the user can reconcile a send whose result was lost. Never enqueue it automatically. */
export function resolveUnknownDelivery(workspaceId: string, taskId: string, outcome: 'retry' | 'review' = 'retry'): void {
  if (currentTask(workspaceId, taskId)?.delivery?.state !== 'unknown') return
  useStore.getState().updateTask(workspaceId, taskId, {
    delivery: undefined, paneId: undefined, verification: undefined,
    status: outcome === 'review' ? 'review' : 'todo',
    runError: outcome === 'review' ? undefined : 'Delivery reviewed. Send manually if another attempt is needed.'
  })
}

export function taskPaneBusy(workspace: Workspace, paneId: string): boolean {
  return workspace.tasks.some((t) =>
    (t.paneId === paneId && (t.status === 'in_progress' || t.verification?.status === 'running')) ||
    (t.delivery?.paneId === paneId && (t.delivery.state === 'sending' || t.delivery.state === 'unknown')))
}

/** Closing a pane or deleting a workspace must stop checks and discard their late results. */
export function watchTaskExecution(): () => void {
  return useStore.subscribe((state, previous) => {
    if (state.workspaces === previous.workspaces) return
    // Account changes can precede the respawn event, even while a check is resolving.
    for (const w of state.workspaces) {
      if (w.panes === previous.workspaces.find((old) => old.id === w.id)?.panes) continue
      for (const task of w.tasks) {
        const delivery = task.delivery
        if (!delivery || task.status !== 'in_progress') continue
        const pane = w.panes.find((p) => p.id === delivery.paneId)
        if (!pane || pane.accountId !== delivery.accountId) {
          state.updateTask(w.id, task.id, { verification: undefined, ...interruptedDelivery(task) })
        }
      }
    }
    for (const [key, run] of pending) {
      const task = currentTask(run.workspaceId, run.taskId)
      if (task?.status !== 'in_progress' || task.delivery !== run.delivery) cancelPending(key)
    }
    for (const [key, run] of checking) {
      const task = currentTask(run.workspaceId, run.taskId)
      if (!task || task.verification?.status !== 'running') cancelChecks(key)
    }
  })
}
