import { setTimeout as delay } from 'node:timers/promises'
import type { PaneConfig } from '@shared/types'

interface WorkspaceSource {
  loadState: typeof import('../persistence').loadState
  pause: (ms: number) => Promise<unknown>
}

export interface PaneWorkspace {
  workspaceId: string
  /** The workspace folder, even when the pane runs in a task worktree elsewhere. */
  root: string
  pane: PaneConfig
  /** Who is calling, for notes it signs: the pane name and agent. */
  author: string
}

/**
 * The workspace a pane belongs to, read from the saved state (the renderer saves shortly after every change).
 */
export async function workspaceOfPane(paneId: string, lookup?: WorkspaceSource): Promise<PaneWorkspace | null> {
  if (!lookup) {
    const { loadState } = await import('../persistence')
    lookup = { loadState, pause: delay }
  }
  for (let attempt = 0; ; attempt++) {
    const state = await lookup.loadState()
    for (const w of state.workspaces ?? []) {
      const pane = w.panes.find((p) => p.id === paneId)
      if (!pane) continue
      const label = pane.label?.trim().replace(/[\r\n*]/g, ' ')
      const own = label ? `${label} (${pane.agent})` : pane.agent
      return { workspaceId: w.id, root: w.path, pane, author: own }
    }
    // Newly created panes may not be saved yet.
    if (attempt >= 4) return null
    await lookup.pause(500)
  }
}
