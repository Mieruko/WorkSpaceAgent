import { useStore } from '../store'
import { focusTerminal } from '../terminals'

/** Brings a pane on screen from anywhere (sidebar, fleet meter): its workspace, the Code view, then keyboard focus. */
export function revealPane(workspaceId: string, paneId: string): void {
  const s = useStore.getState()
  if (s.activeWorkspaceId !== workspaceId) s.setActiveWorkspace(workspaceId)
  else if (s.maximizedPaneId && s.maximizedPaneId !== paneId) s.setMaximized(null)
  s.setView('agents')
  s.setFocused(paneId)
  // The grid may have been display:none until this render; focus once it is laid out.
  requestAnimationFrame(() => focusTerminal(paneId))
}
