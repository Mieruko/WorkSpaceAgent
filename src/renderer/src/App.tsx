import { useEffect, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { AGENT_PRESETS, type AgentStatus } from '@shared/types'
import { selectActiveWorkspace, useStore } from './store'
import { AgentGrid } from './components/AgentGrid'
import { AgentToolbar, LaunchPad } from './components/AgentLauncher'
import { requestClosePane } from './components/TerminalPane'
import { BroadcastBar } from './components/BroadcastBar'
import { Overview } from './features/overview/Overview'
import { KanbanBoard } from './components/KanbanBoard'
import { openWorkspaceFolder, Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { TopBar } from './components/TopBar'
import { AccountsPanel, AccountsWatcher } from './features/accounts'
import { BrowserPanel } from './features/browser'
import { QuotaView } from './features/quota'
import { useQuota } from './features/quota/store'
import { RoutinesView } from './features/routines'
import { MemoryView } from './features/memory'
import { SwarmView } from './features/swarm'
import { applyTaskPaneStatus, watchTaskExecution } from './features/tasks/execution'

function notifyIfAway(paneId: string, prev: AgentStatus | undefined, next: AgentStatus): void {
  if (prev !== 'working' || (next !== 'idle' && next !== 'waiting') || document.hasFocus()) return
  const { workspaces, setActiveWorkspace, setView, setFocused } = useStore.getState()
  const workspace = workspaces.find((w) => w.panes.some((p) => p.id === paneId))
  if (!workspace) return
  const index = workspace.panes.findIndex((p) => p.id === paneId)
  const label = AGENT_PRESETS[workspace.panes[index].agent].label
  const n = new Notification(`${label} ${next === 'waiting' ? 'needs your input' : 'finished'}`, {
    body: `${workspace.name}, pane ${index + 1}`,
    silent: false
  })
  n.onclick = () => {
    window.api.focusWindow()
    setActiveWorkspace(workspace.id)
    setView('agents')
    setFocused(paneId)
  }
}

export function App(): JSX.Element {
  const loaded = useStore((s) => s.loaded)
  const workspaces = useStore((s) => s.workspaces)
  const view = useStore((s) => s.view)
  const active = useStore(selectActiveWorkspace)
  const browserOpen = useStore((s) => s.browserOpen)
  const accountsOpen = useStore((s) => s.accountsOpen)
  const sidebarOpen = useStore((s) => s.sidebarOpen)
  const availability = useQuota((s) => s.availability)
  const [detecting, setDetecting] = useState(false)
  const [detectError, setDetectError] = useState(false)

  async function refreshAgents(): Promise<void> {
    setDetecting(true)
    try {
      useQuota.setState({ availability: await window.api.detectAgents() })
      setDetectError(false)
    } catch {
      setDetectError(true)
    } finally {
      setDetecting(false)
    }
  }

  useEffect(() => {
    const offExecution = watchTaskExecution()
    window.api.store.load().then((state) => useStore.getState().hydrate(state))
    // Restored panes need resolved paths (especially npm .cmd shims) before they mount.
    void refreshAgents()
    const offStatus = window.api.pty.onStatus((id, status, attemptId) => {
      const { statuses } = useStore.getState()
      try { notifyIfAway(id, statuses[id], status) }
      finally { applyTaskPaneStatus(id, statuses[id], status, attemptId) }
    })
    return () => { offStatus(); offExecution() }
  }, [])

  // Persist workspaces (layouts, agents, tasks) shortly after every change.
  useEffect(() => {
    let scheduled = false
    return useStore.subscribe((s, prev) => {
      if (!s.loaded) return
      if (
        s.workspaces === prev.workspaces &&
        s.filedRuns === prev.filedRuns &&
        s.activeWorkspaceId === prev.activeWorkspaceId &&
        s.launchPresets === prev.launchPresets &&
        s.swarmTeams === prev.swarmTeams &&
        s.swarmPreset === prev.swarmPreset &&
        s.swarmCommands === prev.swarmCommands
      )
        return
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        const { workspaces, filedRuns, activeWorkspaceId, launchPresets, swarmTeams, swarmPreset, swarmCommands } = useStore.getState()
        window.api.store.save({ workspaces, filedRuns, activeWorkspaceId, launchPresets, swarmTeams, swarmPreset, swarmCommands })
      })
    })
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Stop composing keys before document shortcuts, React handlers and implicit form submits.
      // The terminal owns its composition events and must still receive them.
      if (e.isComposing || e.keyCode === 229) {
        if ((e.key === 'Enter' || e.key === 'Escape') && !(e.target instanceof Element && e.target.closest('.xterm'))) {
          e.stopImmediatePropagation()
          e.preventDefault()
        }
        return
      }
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.defaultPrevented) return
      const s = useStore.getState()
      const ws = selectActiveWorkspace(s)
      const focused = ws?.panes.find((p) => p.id === s.focusedPaneId)
      if (!ws || s.accountsOpen || document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]')) return
      if (e.code === 'KeyK') s.setView(s.view === 'kanban' ? 'agents' : 'kanban')
      else if (e.code === 'KeyM' && focused && s.view === 'agents') s.setMaximized(s.maximizedPaneId ? null : focused.id)
      else if (e.code === 'KeyN') {
        const kind = focused?.agent ?? s.lastAgent
        if (!e.repeat && availability?.[kind]) s.launchAgents(ws.id, [kind])
      }
      else if (e.code === 'KeyW' && focused && s.view === 'agents') {
        if (!e.repeat) requestClosePane(ws, focused)
      }
      else if (e.code === 'KeyT' && ws) s.tidy(ws.id)
      else if (ws && /^Digit[1-9]$/.test(e.code)) {
        const pane = ws.panes[Number(e.code.slice(5)) - 1]
        if (!pane) return
        s.setView('agents')
        s.setMaximized(null)
        s.setFocused(pane.id)
      } else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [availability])

  if (!loaded || (!availability && !detectError)) return <div className="app app--loading" />

  return (
    <div className="app">
      <TopBar />
      <div className="app__body">
        {sidebarOpen && <Sidebar />}
        <main className="app__main">
          {view === 'overview' && <Overview />}
          {!active && view !== 'overview' && <EmptyState />}
          {active && view === 'agents' && active.panes.length > 0 && (
            <AgentToolbar workspace={active} availability={availability} />
          )}
          {workspaces.map((w) => (
            <AgentGrid
              key={w.id}
              workspace={w}
              visible={view === 'agents' && w.id === active?.id && w.panes.length > 0}
              availability={availability}
            />
          ))}
          {active && view === 'kanban' && <KanbanBoard workspace={active} />}
          {active && view === 'routines' && <RoutinesView workspace={active} />}
          {active && view === 'quota' && <QuotaView workspace={active} />}
          {active && view === 'swarm' && <SwarmView workspace={active} availability={availability} />}
          {active && view === 'memory' && <MemoryView workspace={active} />}
          {active && view === 'agents' && active.panes.length === 0 && (
            <LaunchPad key={active.id} workspace={active} availability={availability} />
          )}
          {workspaces.map((w) => w.panes.length > 0 && (
            <div key={w.id} hidden={view !== 'agents' || w.id !== active?.id}>
              <BroadcastBar workspace={w} />
            </div>
          ))}
        </main>
        {active && browserOpen && <BrowserPanel workspace={active} />}
      </div>
      <AccountsWatcher />
      {accountsOpen && <AccountsPanel onClose={() => useStore.getState().setAccountsOpen(false)} />}
      <StatusBar availability={availability} detecting={detecting} failed={detectError} refresh={refreshAgents} />
    </div>
  )
}

const SHORTCUTS: [string, string][] = [
  ['N', 'Launch another agent'],
  ['W', 'Close the focused agent'],
  ['T', 'Tidy the grid'],
  ['M', 'Maximize the focused pane'],
  ['K', 'Show or hide the task board'],
  ['1–9', 'Focus a pane']
]

function EmptyState(): JSX.Element {
  return (
    <div className="empty">
      <div className="empty__body">
        <h1 className="empty__title">Open a project to start</h1>
        <p className="empty__lede">
          Each project folder becomes a workspace. Run installed AI tools and shells side by side,
          hand them tasks from the board, and get notified when one needs you.
        </p>
        <button type="button" className="btn btn--primary btn--lg" onClick={openWorkspaceFolder}>
          <FolderOpen size={16} />
          Open project folder
        </button>
        <dl className="empty__keys" aria-label="Keyboard shortcuts">
          {SHORTCUTS.map(([key, what]) => (
            <div key={key} className="empty__key">
              <dt>
                <kbd>Ctrl</kbd>
                <kbd>Shift</kbd>
                <kbd>{key}</kbd>
              </dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}
