import { create } from 'zustand'
import type {
  Routine,
  RoutineAgent,
  RoutineDraft,
  RoutineRun,
  RoutinesSnapshot
} from '@shared/features/routines'
import { byAttempt, pendingResult, taskTitle } from '@shared/features/routines'
import type { Workspace } from '@shared/types'
import { useStore } from '../../store'

interface RoutinesState {
  loaded: boolean
  routines: Routine[]
  /** Runs without their output; see `outputs`. */
  runs: RoutineRun[]
  filingErrors: Record<string, FilingError>
  availability: Record<RoutineAgent, boolean>
  /** Full output per run id, fetched when a run is opened and extended by live chunks. */
  outputs: Record<string, string>
  /** Routine whose detail drawer is open. */
  selectedId: string | null
  /** Create/edit dialog contents; null when closed. */
  editing: RoutineDraft | null

  apply: (snapshot: RoutinesSnapshot) => void
  appendOutput: (runId: string, chunk: string) => void
  loadOutput: (runId: string) => Promise<void>
  select: (routineId: string | null) => void
  edit: (draft: RoutineDraft | null) => void
}

export const useRoutines = create<RoutinesState>((set, get) => ({
  loaded: false,
  routines: [],
  runs: [],
  filingErrors: {},
  availability: { claude: false, codex: false, antigravity: false },
  outputs: {},
  selectedId: null,
  editing: null,

  apply: ({ routines, runs, availability }) =>
    set((s) => ({
      loaded: true,
      routines,
      runs: mergeSnapshot(s.runs, runs),
      availability,
      selectedId: s.selectedId && routines.some((r) => r.id === s.selectedId) ? s.selectedId : null
    })),
  appendOutput: (runId, chunk) =>
    set((s) => (runId in s.outputs ? { outputs: { ...s.outputs, [runId]: s.outputs[runId] + chunk } } : s)),
  loadOutput: async (runId) => {
    const run = await window.api.routines.getRun(runId)
    if (!run) return
    // Chunks that arrived while the request was in flight are already part of run.output.
    set({ outputs: { ...get().outputs, [runId]: run.output } })
  },
  select: (selectedId) => set({ selectedId }),
  edit: (editing) => set({ editing })
}))

/** Newest attempt first. */
export const runsOf = (runs: RoutineRun[], routineId: string): RoutineRun[] =>
  runs.filter((r) => r.routineId === routineId).sort((a, b) => byAttempt(b, a))

export const needsReview = (runs: RoutineRun[], routineId: string): number =>
  runs.filter((r) => r.routineId === routineId && r.status === 'succeeded' && !r.reviewed).length

export const activeRun = (runs: RoutineRun[], routineId: string): RoutineRun | undefined =>
  runs.find((r) => r.routineId === routineId && r.status === 'running')

// ---------- Kanban: every successful run lands in its workspace's Review column ----------

export { taskTitle }

type FilingError = 'checkpoint' | 'mark' | 'choice'
const filing = new Set<string>()
let retryTimer: ReturnType<typeof setTimeout> | undefined

let workspaceRevision = 0

/** A snapshot already in transit must not undo an acknowledged result or user choice. */
function mergeSnapshot(previous: RoutineRun[], incoming: RoutineRun[]): RoutineRun[] {
  const byId = new Map(previous.map((r) => [r.id, r]))
  return incoming.map((run) => {
    const prior = byId.get(run.id)
    if (!prior || !pendingResult(run)) return run
    if (prior.taskAdded || prior.dismissed || (prior.taskWorkspaceId && !run.taskWorkspaceId)) {
      return { ...run, taskAdded: prior.taskAdded, dismissed: prior.dismissed, taskWorkspaceId: prior.taskWorkspaceId }
    }
    return run
  })
}

function cardWorkspace(workspaces: Workspace[], runId: string): Workspace | undefined {
  return workspaces.find((w) => w.tasks.some((task) => task.source?.runId === runId))
}

function target(run: RoutineRun, routines: Routine[]) {
  const routine = routines.find((r) => r.id === run.routineId)
  return {
    workspaceId: run.taskWorkspaceId ?? routine?.workspaceId,
    title: run.taskTitle ?? (routine ? taskTitle(routine) : 'Routine result'),
    agent: routine?.agent
  }
}

export interface UnresolvedResult {
  id: string
  routineId: string
  workspaceId?: string
  title: string
  agent?: RoutineAgent
  summary: string
  timestamp: number
  /** When it began to wait; null for a run without a recorded end. */
  finishedAt: number | null
  reason: 'missing-workspace' | 'filing-failed'
  error?: FilingError
}

/** Global, including results from removed projects and deleted schedules. Key by source.runId. */
export function selectUnresolvedResults(
  state: Pick<RoutinesState, 'runs' | 'routines' | 'filingErrors'>,
  workspaces: Workspace[],
  filedRuns: readonly string[] = []
): UnresolvedResult[] {
  const results: UnresolvedResult[] = []
  for (const run of state.runs) {
    if (!pendingResult(run)) continue
    const info = target(run, state.routines)
    const workspaceId = cardWorkspace(workspaces, run.id)?.id ?? info.workspaceId
    const error = state.filingErrors[run.id]
    const missing = !filedRuns.includes(run.id) && !workspaces.some((w) => w.id === workspaceId)
    if (!missing && !error) continue
    results.push({
      ...info, id: run.id, routineId: run.routineId, workspaceId, summary: run.summary,
      timestamp: run.finishedAt ?? run.startedAt, finishedAt: run.finishedAt, error,
      reason: missing && (!error || error === 'choice') ? 'missing-workspace' : 'filing-failed'
    })
  }
  return results
}

function reportFailure(id: string, error: FilingError): void {
  useRoutines.setState((s) => ({ filingErrors: { ...s.filingErrors, [id]: error } }))
  if (error === 'choice' || retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    fileTasks()
  }, 5000)
}

function committed(id: string, patch: Partial<RoutineRun>): void {
  useRoutines.setState((state) => {
    const filingErrors = { ...state.filingErrors }
    delete filingErrors[id]
    return { filingErrors, runs: state.runs.map((r) => r.id === id ? { ...r, ...patch } : r) }
  })
  if (retryTimer && !Object.keys(useRoutines.getState().filingErrors).length) {
    clearTimeout(retryTimer)
    retryTimer = undefined
  }
}

/** Persist a deliberate reroute or dismissal before creating any card. */
export async function resolveResult(id: string, workspaceId: string | null): Promise<void> {
  const { workspaces, filedRuns } = useStore.getState()
  const { runs, routines } = useRoutines.getState()
  const run = runs.find((r) => r.id === id)
  if (!run || !pendingResult(run) || filing.has(id)) return
  if (filedRuns.includes(id) || cardWorkspace(workspaces, id)) return
  const current = target(run, routines).workspaceId
  if (workspaces.some((w) => w.id === current)) return
  if (workspaceId !== null && !workspaces.some((w) => w.id === workspaceId)) return
  filing.add(id)
  try {
    await window.api.routines.resolveResult(id, workspaceId)
    committed(id, workspaceId === null ? { dismissed: true, reviewed: true } : { taskWorkspaceId: workspaceId })
  } catch {
    reportFailure(id, 'choice')
  } finally {
    filing.delete(id)
    fileTasks()
  }
}

async function file(run: RoutineRun, routines: Routine[]): Promise<void> {
  const { id } = run
  const app = useStore.getState()
  const receipt = app.filedRuns.includes(id)
  const existing = cardWorkspace(app.workspaces, id)
  const { workspaceId, title } = target(run, routines)
  const createCard = !run.taskAdded && !receipt && !existing
  if (createCard && !app.workspaces.some((w) => w.id === workspaceId)) return

  const revision = workspaceRevision
  filing.add(id)
  let step: FilingError = 'checkpoint'
  try {
    if (createCard && workspaceId) {
      app.addTask(workspaceId, title, run.summary, {
        status: 'review', source: { kind: 'routine', routineId: run.routineId, runId: id }
      })
    } else if (!receipt && existing) {
      // Adopt a linked card saved before receipts existed, even if it has since moved.
      useStore.setState({ filedRuns: [...app.filedRuns, id] })
    } else if (useRoutines.getState().filingErrors[id] === 'checkpoint') {
      // A failed StateWriter flush consumed its queue. Re-enqueue the current state.
      useStore.setState({ filedRuns: [...app.filedRuns] })
    }
    await Promise.resolve() // App's persistence microtask must enqueue the save before the barrier.
    await window.api.store.checkpoint()
    // Card deletion and project removal keep the receipt, even during either write.
    step = 'mark'
    await window.api.routines.markTaskAdded(id)
    committed(id, { taskAdded: true })
    app.clearFiledRun(id)
  } catch {
    reportFailure(id, step)
  } finally {
    filing.delete(id)
    // The workspace listener skipped this run while its write was in flight.
    if (workspaceRevision !== revision) fileTasks(id)
  }
}

export function fileTasks(onlyId?: string): void {
  const { loaded, filedRuns } = useStore.getState()
  if (!loaded) return
  const { runs, routines } = useRoutines.getState()
  for (const run of runs) {
    if ((onlyId && run.id !== onlyId) || filing.has(run.id)) continue
    // A crash after routines.json was replaced may leave a receipt. Replay the
    // idempotent acknowledgement before clearing it. Ignore older handled runs.
    if (pendingResult(run) || (run.taskAdded && filedRuns.includes(run.id))) void file(run, routines)
  }
}

let started = false

/** Module-level sync with the main process, so results are filed even while the view is closed. */
export function startRoutinesSync(): void {
  if (started || typeof window === 'undefined' || !window.api?.routines) return
  started = true
  const api = window.api.routines
  let receivedSnapshot = false
  api.onEvent((event) => {
    const s = useRoutines.getState()
    if (event.type === 'snapshot') {
      receivedSnapshot = true
      s.apply(event.snapshot)
      fileTasks()
    } else if (event.type === 'output') s.appendOutput(event.runId, event.chunk)
    else if (event.type === 'open') {
      const app = useStore.getState()
      if (app.workspaces.some((w) => w.id === event.workspaceId)) app.setActiveWorkspace(event.workspaceId)
      app.setView('routines')
      s.select(event.routineId)
    }
  })
  api.list().then((snapshot) => {
    if (receivedSnapshot) return
    useRoutines.getState().apply(snapshot)
    fileTasks()
  })
  useStore.subscribe((s, prev) => {
    if (!s.loaded || (prev.loaded && prev.workspaces === s.workspaces)) return
    // Reconcile on hydration and when a missing project returns, even without another IPC event.
    const previous = new Set(prev.workspaces.map((w) => w.id))
    if (!prev.loaded || previous.size !== s.workspaces.length || s.workspaces.some((w) => !previous.has(w.id))) {
      workspaceRevision++
      fileTasks()
    }
  })
}
