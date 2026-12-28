import { useEffect } from 'react'
import { create } from 'zustand'
import { swarmPaneIndex } from './features/swarm/presentation'
import { revealPane } from './components/revealPane'
import { useStore, type View } from './store'

/** A place the app can take the user to. Going there only navigates: it never approves, resends or marks anything as seen. */
export type Target =
  | { kind: 'pane'; workspaceId: string; paneId: string; swarmId?: string }
  /** `review` also opens the card's changes and checks. */
  | { kind: 'task'; workspaceId: string; taskId: string; review?: boolean }
  /** With `taskId`, that task in the swarm's task monitor; with `messageId`, that message in its chat; with `recovery`, its sessions. */
  | { kind: 'swarm'; workspaceId: string; swarmId: string; taskId?: string; messageId?: string; recovery?: boolean }
  | { kind: 'routine'; workspaceId: string; routineId: string; runId?: string }
  | { kind: 'account'; accountId?: string }

type Place = Exclude<Target, { kind: 'pane' }>
const VIEWS: Partial<Record<Target['kind'], View>> = { task: 'kanban', swarm: 'swarm', routine: 'routines' }

/** Where the user is being taken, until the view that shows it has selected it. */
export const useTarget = create<{ target: Place | null }>(() => ({ target: null }))

/** Opens the exact item. Returns false, without navigating, when it is already known to be gone. */
export function openTarget(target: Target): boolean {
  const store = useStore.getState()
  if (target.kind === 'account') {
    store.setAccountsOpen(true)
    useTarget.setState({ target })
    return true
  }
  const workspace = store.workspaces.find((w) => w.id === target.workspaceId)
  if (!workspace || (target.kind === 'pane' && !workspace.panes.some((p) => p.id === target.paneId)) ||
    (target.kind === 'task' && !workspace.tasks.some((t) => t.id === target.taskId))) return false
  if (target.kind === 'pane' && target.swarmId && swarmPaneIndex(workspace, target.swarmId, target.paneId) < 0) return false
  store.setAccountsOpen(false)
  if (target.kind === 'pane') {
    useTarget.setState({ target: null })
    revealPane(workspace.id, target.paneId)
    return true
  }
  if (store.activeWorkspaceId !== workspace.id) store.setActiveWorkspace(workspace.id)
  store.setView(VIEWS[target.kind]!)
  // Last, so the move above does not count as the user going somewhere else.
  useTarget.setState({ target })
  return true
}

// An item that never appeared must not pull the user back after they went somewhere else.
useStore.subscribe((s, prev) => {
  if (s.view === prev.view && s.activeWorkspaceId === prev.activeWorkspaceId && s.accountsOpen === prev.accountsOpen) return
  if (useTarget.getState().target) useTarget.setState({ target: null })
})

/**
 * For the view that shows this kind of item. `arrive` selects it and returns true, or returns false
 * to be asked again after the next render, for example while its list is loading.
 */
export function useArrival<K extends Place['kind']>(kind: K, arrive: (target: Extract<Place, { kind: K }>) => boolean): void {
  const target = useTarget((s) => s.target)
  useEffect(() => {
    if (target?.kind === kind && arrive(target as Extract<Place, { kind: K }>)) useTarget.setState({ target: null })
  })
}
