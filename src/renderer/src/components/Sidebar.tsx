import { useState } from 'react'
import { ChevronRight, FolderOpen, Plus, UserRound, X } from 'lucide-react'
import { AGENT_PRESETS, type Workspace } from '@shared/types'
import { selectActiveWorkspace, useStore } from '../store'
import { AgentIcon } from './AgentIcon'
import { IconButton } from './IconButton'
import { modifier } from '../shortcuts'
import { revealPane } from './revealPane'
import { mostUrgent, StatusDot } from './StatusDot'

const COLLAPSED_KEY = 'wsa.collapsedWorkspaces'

function readCollapsed(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export async function openWorkspaceFolder(): Promise<void> {
  const path = await window.api.pickFolder()
  if (path) useStore.getState().addWorkspace(path)
}

function WorkspaceNode({
  workspace,
  collapsed,
  onToggle
}: {
  workspace: Workspace
  collapsed: boolean
  onToggle: () => void
}): JSX.Element {
  const active = useStore((s) => s.activeWorkspaceId === workspace.id)
  const statuses = useStore((s) => s.statuses)
  const focusedPaneId = useStore((s) => s.focusedPaneId)
  const codeView = useStore((s) => s.view === 'agents')
  const { setActiveWorkspace, removeWorkspace } = useStore.getState()
  const summary = mostUrgent(workspace.panes.map((p) => statuses[p.id]))
  const count = workspace.panes.length

  const close = (): void => {
    const what = count ? ` Its ${count} ${count === 1 ? 'agent' : 'agents'} will be stopped.` : ''
    if (window.confirm(`Close workspace "${workspace.name}"?${what}`)) removeWorkspace(workspace.id)
  }

  return (
    <li className="tree__node">
      <div
        className={`tree__row tree__row--ws${active ? ' tree__row--active' : ''}`}
        onAuxClick={(e) => e.button === 1 && close()}
      >
        <button
          type="button"
          className="tree__twisty"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${workspace.name}`}
          disabled={count === 0}
          onClick={onToggle}
        >
          <ChevronRight size={14} />
        </button>
        <button
          type="button"
          className="tree__main"
          title={[workspace.name, workspace.path].join('\n')}
          aria-current={active ? 'true' : undefined}
          onClick={() => setActiveWorkspace(workspace.id)}
        >
          <span className="tree__name">{workspace.name}</span>
          {/* Its panes, which name their state, are hidden. */}
          {summary && collapsed && <StatusDot status={summary} withLabel />}
        </button>
        {summary && !collapsed && <StatusDot status={summary} />}
        <span className="tree__end">
          <span className="tree__count" aria-label={`${count} ${count === 1 ? 'pane' : 'panes'}`}>
            {count}
          </span>
          <IconButton className="tree__close" label={`Close workspace ${workspace.name}`} onClick={close}>
            <X size={13} />
          </IconButton>
        </span>
      </div>
      {!collapsed && count > 0 && (
        <ul className="tree__panes">
          {workspace.panes.map((pane, i) => {
            const status = statuses[pane.id] ?? 'starting'
            const current = active && codeView && focusedPaneId === pane.id
            return (
              <li key={pane.id}>
                <button
                  type="button"
                  className={`tree__row tree__row--pane${current ? ' tree__row--current' : ''}`}
                  onClick={() => revealPane(workspace.id, pane.id)}
                  title={`Focus pane ${i + 1}${i < 9 ? ` (${modifier}+Shift+${i + 1})` : ''}`}
                >
                  <AgentIcon kind={pane.agent} size="dot" />
                  <span className="tree__label">{pane.label ?? AGENT_PRESETS[pane.agent].label}</span>
                  <span className="tree__meta">Pane {i + 1}</span>
                  <StatusDot status={status} withLabel />
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}

/** Workspace tree: each project folder with its running agent panes nested under it. */
export function Sidebar(): JSX.Element {
  const workspaces = useStore((s) => s.workspaces)
  const active = useStore(selectActiveWorkspace)
  const setAccountsOpen = useStore((s) => s.setAccountsOpen)
  const [collapsed, setCollapsed] = useState<string[]>(readCollapsed)

  const toggle = (id: string): void =>
    setCollapsed((current) => {
      const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next))
      } catch {
        // Preference only.
      }
      return next
    })

  return (
    <nav className="sidebar" aria-label="Workspaces">
      <div className="sidebar__head">
        <h2 className="sidebar__title">Workspaces</h2>
        <IconButton label="Open project folder" onClick={openWorkspaceFolder}>
          <Plus size={15} />
        </IconButton>
      </div>
      <div className="sidebar__scroll">
        {workspaces.length === 0 ? (
          <p className="sidebar__empty">Open a project folder to create a workspace.</p>
        ) : (
          <ul className="tree">
            {workspaces.map((w) => (
              <WorkspaceNode
                key={w.id}
                workspace={w}
                collapsed={collapsed.includes(w.id)}
                onToggle={() => toggle(w.id)}
              />
            ))}
          </ul>
        )}
      </div>
      <div className="sidebar__foot">
        <button type="button" className="account-chip" onClick={() => setAccountsOpen(true)}>
          <span className="account-chip__avatar" aria-hidden="true">
            <UserRound size={14} />
          </span>
          <span className="account-chip__text">
            <span className="account-chip__name">Accounts</span>
            <span className="account-chip__meta">Sign-ins and limits</span>
          </span>
        </button>
        <IconButton
          label={active ? `Open ${active.name} in file manager` : 'Open folder in file manager'}
          disabled={!active}
          onClick={() => active && window.api.openPath(active.path)}
        >
          <FolderOpen size={15} />
        </IconButton>
      </div>
    </nav>
  )
}
