import { create } from 'zustand'
import { markSpent } from '@shared/features/accounts'
import { blockedReason, completionError, dependencyError } from '@shared/task-policy'
import {
  MAX_PANES,
  type AgentKind,
  type AgentStatus,
  type DockZone,
  type LaunchPreset,
  type PaneConfig,
  type PersistedState,
  type SwarmSavedCommand,
  type Task,
  type TaskStatus,
  type Workspace
} from '@shared/types'
import type { SwarmDraftMember } from '@shared/features/swarm'
import {
  balancedLayout,
  dockPane,
  insertPane,
  paneIdsOf,
  removePane,
  replacePaneId,
  setSizesAt
} from './layout'

/** agents = the terminal grid ("Code"), routines = scheduled agents. */
export type View = 'overview' | 'agents' | 'kanban' | 'routines' | 'quota' | 'swarm' | 'memory'

interface AppStore extends PersistedState {
  filedRuns: string[]
  clearFiledRun: (runId: string) => void
  loaded: boolean
  view: View
  /** Live status per pane id; not persisted. */
  statuses: Record<string, AgentStatus>
  /** Pane shown full-size in its grid, if any. */
  maximizedPaneId: string | null
  focusedPaneId: string | null
  /** Agent kind used by quick-add (Ctrl+Shift+N) — the last one launched. */
  lastAgent: AgentKind
  /** Built-in browser panel on the right of the main area. */
  browserOpen: boolean
  accountsOpen: boolean
  setBrowserOpen: (open: boolean) => void
  setAccountsOpen: (open: boolean) => void
  /** Left workspace tree; remembered per machine (UI preference, not workspace data). */
  sidebarOpen: boolean
  setSidebarOpen: (open: boolean) => void

  hydrate: (state: Partial<PersistedState>) => void
  setView: (view: View) => void
  setStatus: (paneId: string, status: AgentStatus) => void
  setMaximized: (paneId: string | null) => void
  setFocused: (paneId: string | null) => void

  addWorkspace: (path: string) => void
  removeWorkspace: (id: string) => void
  setActiveWorkspace: (id: string) => void

  /** Starts agents in new panes (up to MAX_PANES) and arranges them. Returns how many started. */
  launchAgents: (workspaceId: string, agents: AgentKind[], options?: Pick<PaneConfig, 'cwd' | 'taskId' | 'swarmId' | 'label' | 'role' | 'model' | 'accountId' | 'reasoningEffort' | 'speed'> & { accountIds?: string[] }) => number
  launchPanes: (workspaceId: string, panes: PaneConfig[]) => number
  setPaneFallback: (workspaceId: string, paneId: string, fallback: PaneConfig['fallback']) => void
  setPaneAccount: (paneId: string, accountId: string, limitedId?: string) => void
  prepareTaskPane: (workspaceId: string, paneId: string, cwd: string, taskId: string) => string
  /** Starts another agent of the same kind and docks it to the right of `paneId`. Returns how many started. */
  launchBeside: (workspaceId: string, paneId: string) => number
  closePane: (workspaceId: string, paneId: string) => void
  setPaneAgent: (workspaceId: string, paneId: string, agent: AgentKind) => void
  /** Gives a pane a new id so its terminal is torn down and relaunched. */
  restartPane: (workspaceId: string, paneId: string) => void
  /** Re-tiles every pane into a balanced grid and turns auto-arrange back on. */
  tidy: (workspaceId: string) => void
  dock: (workspaceId: string, sourceId: string, targetId: string, zone: DockZone) => void
  resizeSplit: (workspaceId: string, path: number[], sizes: number[]) => void

  saveLaunchPreset: (name: string, agents: AgentKind[]) => void
  deleteLaunchPreset: (id: string) => void
  setSwarmDraft: (teams: Record<string, SwarmDraftMember[]>, preset: string) => void
  addSwarmCommand: (command: Omit<SwarmSavedCommand, 'id'>) => void
  updateSwarmCommand: (id: string, patch: Partial<Omit<SwarmSavedCommand, 'id'>>) => void
  deleteSwarmCommand: (id: string) => void

  /** Returns the new task's id. */
  addTask: (workspaceId: string, title: string, description: string, options?: Partial<Pick<Task, 'status' | 'source' | 'isolated' | 'dependsOn' | 'checkCommands' | 'checklist'>>) => string
  updateTask: (workspaceId: string, taskId: string, patch: Partial<Omit<Task, 'id'>>) => void
  moveTask: (workspaceId: string, taskId: string, status: TaskStatus) => void
  deleteTask: (workspaceId: string, taskId: string) => void
}

const uid = (): string => crypto.randomUUID()

const SIDEBAR_KEY = 'wsa.sidebarOpen'
function readSidebarOpen(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) !== 'false'
  } catch {
    return true
  }
}

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** A restart cannot tell whether Enter reached the CLI or what work it completed. */
export function interruptedDelivery(task: Task): Partial<Task> {
  if (!task.delivery || task.delivery.state === 'failed') return {}
  return {
    status: 'todo', delivery: { ...task.delivery, state: 'unknown' },
    runError: 'Task interrupted. Inspect the terminal and checkout before deciding whether to retry.'
  }
}

/** Brings workspaces saved by older versions (fixed layout sizes) onto the split-tree model. */
function migrate(w: Workspace): Workspace {
  const panes: PaneConfig[] = Array.isArray(w.panes) ? w.panes : []
  const layout = w.layout && typeof w.layout === 'object' ? w.layout : null
  const ids = paneIdsOf(layout)
  const consistent = layout !== null && ids.length === panes.length && panes.every((p) => ids.includes(p.id))
  return {
    ...w,
    panes,
    layout: consistent ? layout : balancedLayout(panes.map((p) => p.id)),
    autoArrange: consistent ? (w.autoArrange ?? true) : true,
    tasks: Array.isArray(w.tasks) ? w.tasks.map((t) => ({
      ...t,
      ...(t.status === 'in_progress' ? { status: 'todo' as const, runError: 'Task interrupted by an app restart. Send it to an idle agent to retry.' } : {}),
      ...(t.status === 'in_progress' || t.delivery?.state === 'sending' ? interruptedDelivery(t) : {}),
      ...(t.verification?.status === 'running' ? { verification: { ...t.verification, status: 'failed' as const, error: 'Checks were interrupted by an app restart. Run them again.' } } : {}),
      ...(t.verification?.status === 'passed' && t.checkCommands?.length && !t.worktree?.mergedCommit ? {
        verification: { ...t.verification, status: 'failed' as const, error: 'Checks must run again after an app restart.' }
      } : {})
    })) : []
  }
}

export const DEFAULT_PRESETS: LaunchPreset[] = [
  { id: 'default-claude-codex', name: 'Claude + Codex', agents: ['claude', 'codex'] },
  { id: 'default-4-claude', name: '4× Claude', agents: ['claude', 'claude', 'claude', 'claude'] },
  { id: 'default-squad', name: 'Squad', agents: ['claude', 'claude', 'claude', 'codex', 'codex', 'shell'] }
]

export const useStore = create<AppStore>((set, get) => {
  const mapWorkspace = (id: string, fn: (w: Workspace) => Workspace) =>
    set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === id ? fn(w) : w)) }))

  const mapTask = (workspaceId: string, taskId: string, fn: (t: Task) => Task) =>
    mapWorkspace(workspaceId, (w) => ({
      ...w,
      tasks: w.tasks.map((t) => (t.id === taskId ? fn(t) : t))
    }))

  const interruptPaneTasks = (tasks: Task[], paneId: string): Task[] => tasks.map((task) =>
    (task.delivery?.state === 'sending' ? task.delivery.paneId === paneId :
      task.paneId === paneId && (task.status === 'in_progress' || task.verification?.status === 'running')) ? {
      ...task, status: 'todo', verification: undefined, runError: 'Agent pane was closed or restarted. Send the task again to retry.',
      ...interruptedDelivery(task), updatedAt: Date.now()
    } : task)

  return {
    workspaces: [],
    filedRuns: [],
    activeWorkspaceId: null,
    launchPresets: DEFAULT_PRESETS,
    loaded: false,
    view: 'agents',
    statuses: {},
    maximizedPaneId: null,
    focusedPaneId: null,
    lastAgent: 'claude',
    browserOpen: false,
    accountsOpen: false,
    setBrowserOpen: (browserOpen) => set({ browserOpen }),
    setAccountsOpen: (accountsOpen) => set({ accountsOpen }),
    sidebarOpen: readSidebarOpen(),
    setSidebarOpen: (sidebarOpen) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, String(sidebarOpen))
      } catch {
        // Preference only; ignore storage failures.
      }
      set({ sidebarOpen })
    },

    hydrate: (state) =>
      set({
        workspaces: (state.workspaces ?? []).map(migrate),
        filedRuns: state.filedRuns ?? [],
        activeWorkspaceId: state.activeWorkspaceId ?? null,
        launchPresets: state.launchPresets ?? DEFAULT_PRESETS,
        swarmTeams: state.swarmTeams,
        swarmPreset: state.swarmPreset,
        swarmCommands: state.swarmCommands ?? [],
        loaded: true
      }),
    setView: (view) => set({ view }),
    setStatus: (paneId, status) => set((s) => ({ statuses: { ...s.statuses, [paneId]: status } })),
    setMaximized: (maximizedPaneId) => set({ maximizedPaneId }),
    setFocused: (focusedPaneId) => set({ focusedPaneId }),

    addWorkspace: (path) => {
      const workspace: Workspace = {
        id: uid(),
        name: folderName(path),
        path,
        panes: [],
        layout: null,
        autoArrange: true,
        tasks: []
      }
      set((s) => ({ workspaces: [...s.workspaces, workspace], activeWorkspaceId: workspace.id }))
    },
    removeWorkspace: (id) =>
      set((s) => {
        const workspaces = s.workspaces.filter((w) => w.id !== id)
        const activeWorkspaceId =
          s.activeWorkspaceId === id ? (workspaces[0]?.id ?? null) : s.activeWorkspaceId
        return { workspaces, activeWorkspaceId }
      }),
    setActiveWorkspace: (activeWorkspaceId) => set({ activeWorkspaceId, maximizedPaneId: null }),

    launchAgents: (workspaceId, agents, { accountIds, accountId, ...options } = {}) => {
      const workspace = get().workspaces.find((w) => w.id === workspaceId)
      if (!workspace) return 0
      const room = MAX_PANES - workspace.panes.length
      const added = agents.slice(0, Math.max(room, 0)).map((agent, index) => ({
        id: uid(), agent, ...options, accountId: accountIds?.[index] ?? accountId
      }))
      return get().launchPanes(workspaceId, added)
    },
    launchPanes: (workspaceId, added) => {
      const workspace = get().workspaces.find((w) => w.id === workspaceId)
      if (!workspace || !added.length || workspace.panes.length + added.length > MAX_PANES) return 0
      const panes = [...workspace.panes, ...added]
      const layout = workspace.autoArrange
        ? balancedLayout(panes.map((p) => p.id))
        : added.reduce((node, p) => insertPane(node, p.id), workspace.layout)
      mapWorkspace(workspaceId, (w) => ({ ...w, panes, layout }))
      set({
        lastAgent: added[added.length - 1].agent,
        focusedPaneId: added[0].id,
        maximizedPaneId: null,
        view: 'agents'
      })
      return added.length
    },
    setPaneFallback: (workspaceId, paneId, fallback) => mapWorkspace(workspaceId, (w) => ({
      ...w,
      panes: w.panes.map((p) => p.id === paneId ? { ...p, fallback } : p)
    })),
    setPaneAccount: (paneId, accountId, limitedId) => {
      const workspace = get().workspaces.find((w) => w.panes.some((pane) => pane.id === paneId && (limitedId || pane.accountId !== accountId)))
      if (workspace) mapWorkspace(workspace.id, (w) => ({
        ...w,
        panes: w.panes.map((pane) => pane.id === paneId ? {
          ...pane, accountId, fallback: limitedId ? markSpent(pane.fallback, limitedId) : pane.fallback
        } : pane)
      }))
    },
    prepareTaskPane: (workspaceId, paneId, cwd, taskId) => {
      const id = uid()
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        panes: w.panes.map((p) => p.id === paneId ? { ...p, id, cwd, taskId } : p),
        layout: replacePaneId(w.layout, paneId, id)
      }))
      set((s) => ({
        focusedPaneId: s.focusedPaneId === paneId ? id : s.focusedPaneId,
        maximizedPaneId: s.maximizedPaneId === paneId ? id : s.maximizedPaneId
      }))
      return id
    },
    launchBeside: (workspaceId, paneId) => {
      const source = get().workspaces.find((w) => w.id === workspaceId)?.panes.find((p) => p.id === paneId)
      if (!source || get().launchAgents(workspaceId, [source.agent]) === 0) return 0
      const added = get().workspaces.find((w) => w.id === workspaceId)?.panes.at(-1)
      if (added) get().dock(workspaceId, added.id, paneId, 'right')
      return 1
    },
    closePane: (workspaceId, paneId) => {
      mapWorkspace(workspaceId, (w) => {
        const panes = w.panes.filter((p) => p.id !== paneId)
        const layout = w.autoArrange ? balancedLayout(panes.map((p) => p.id)) : removePane(w.layout, paneId)
        return { ...w, panes, layout, tasks: interruptPaneTasks(w.tasks, paneId) }
      })
      set((s) => ({
        maximizedPaneId: s.maximizedPaneId === paneId ? null : s.maximizedPaneId,
        focusedPaneId: s.focusedPaneId === paneId ? null : s.focusedPaneId
      }))
    },
    setPaneAgent: (workspaceId, paneId, agent) => {
      const id = uid()
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        panes: w.panes.map((p) => (p.id === paneId ? { ...p, id, agent, model: undefined, accountId: undefined, fallback: undefined, reasoningEffort: undefined, speed: undefined } : p)),
        layout: replacePaneId(w.layout, paneId, id),
        tasks: interruptPaneTasks(w.tasks, paneId)
      }))
      set((s) => ({
        lastAgent: agent,
        focusedPaneId: s.focusedPaneId === paneId ? id : s.focusedPaneId,
        maximizedPaneId: s.maximizedPaneId === paneId ? id : s.maximizedPaneId
      }))
    },
    restartPane: (workspaceId, paneId) => {
      const id = uid()
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        panes: w.panes.map((p) => (p.id === paneId ? { ...p, id } : p)),
        layout: replacePaneId(w.layout, paneId, id),
        tasks: interruptPaneTasks(w.tasks, paneId)
      }))
      set((s) => ({
        focusedPaneId: s.focusedPaneId === paneId ? id : s.focusedPaneId,
        maximizedPaneId: s.maximizedPaneId === paneId ? id : s.maximizedPaneId
      }))
    },
    tidy: (workspaceId) => {
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        layout: balancedLayout(w.panes.map((p) => p.id)),
        autoArrange: true
      }))
      set({ maximizedPaneId: null })
    },
    dock: (workspaceId, sourceId, targetId, zone) =>
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        layout: dockPane(w.layout, sourceId, targetId, zone),
        autoArrange: false
      })),
    resizeSplit: (workspaceId, path, sizes) =>
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        layout: w.layout && setSizesAt(w.layout, path, sizes),
        autoArrange: false
      })),

    saveLaunchPreset: (name, agents) =>
      set((s) => ({ launchPresets: [...s.launchPresets, { id: uid(), name, agents }] })),
    deleteLaunchPreset: (id) =>
      set((s) => ({ launchPresets: s.launchPresets.filter((p) => p.id !== id) })),
    setSwarmDraft: (swarmTeams, swarmPreset) => set({ swarmTeams, swarmPreset }),
    addSwarmCommand: (command) => set((s) => ({ swarmCommands: [...(s.swarmCommands ?? []), { ...command, id: uid() }] })),
    updateSwarmCommand: (id, patch) =>
      set((s) => ({ swarmCommands: (s.swarmCommands ?? []).map((c) => (c.id === id ? { ...c, ...patch } : c)) })),
    deleteSwarmCommand: (id) => set((s) => ({ swarmCommands: (s.swarmCommands ?? []).filter((c) => c.id !== id) })),

    addTask: (workspaceId, title, description, options) => {
      const now = Date.now()
      const task: Task = { id: uid(), title, description, status: 'todo', isolated: false, ...options, createdAt: now, updatedAt: now }
      set((s) => {
        if (!s.workspaces.some((w) => w.id === workspaceId)) return s
        const runId = task.source?.kind === 'routine' ? task.source.runId : undefined
        return {
          workspaces: s.workspaces.map((w) => w.id === workspaceId ? { ...w, tasks: [...w.tasks, task] } : w),
          filedRuns: runId && !s.filedRuns.includes(runId) ? [...s.filedRuns, runId] : s.filedRuns
        }
      })
      return task.id
    },
    clearFiledRun: (runId) =>
      set((s) => s.filedRuns.includes(runId) ? { filedRuns: s.filedRuns.filter((id) => id !== runId) } : s),
    updateTask: (workspaceId, taskId, patch) => {
      const w = get().workspaces.find((w) => w.id === workspaceId)
      const t = w?.tasks.find((t) => t.id === taskId)
      if (!w || !t) return
      const error = patch.dependsOn && dependencyError(w.tasks, taskId, patch.dependsOn)
      if (error) throw new Error(error)
      const checksChanged = patch.checkCommands && JSON.stringify(patch.checkCommands) !== JSON.stringify(t.checkCommands ?? [])
      mapTask(workspaceId, taskId, (t) => ({ ...t, ...patch, ...(checksChanged ? { verification: undefined } : {}), updatedAt: Date.now() }))
    },
    moveTask: (workspaceId, taskId, status) => {
      const w = get().workspaces.find((w) => w.id === workspaceId)
      const t = w?.tasks.find((t) => t.id === taskId)
      if (!w || !t) return
      if (t.delivery?.state === 'sending' || t.delivery?.state === 'unknown') {
        throw new Error('Wait for delivery or inspect the interrupted task before moving it.')
      }
      const error = status === 'done' ? completionError(t) : status === 'in_progress' ? blockedReason(w, t) : undefined
      if (error) throw new Error(error)
      mapTask(workspaceId, taskId, (t) => ({
        ...t, status, delivery: status === 'in_progress' ? t.delivery : undefined, updatedAt: Date.now()
      }))
    },
    deleteTask: (workspaceId, taskId) =>
      mapWorkspace(workspaceId, (w) => ({ ...w, tasks: w.tasks.filter((t) => t.id !== taskId) }))
  }
})

export const selectActiveWorkspace = (s: AppStore): Workspace | undefined =>
  s.workspaces.find((w) => w.id === s.activeWorkspaceId)
