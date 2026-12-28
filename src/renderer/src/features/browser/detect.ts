import { AGENT_PRESETS } from '@shared/types'
import { selectActiveWorkspace, useStore } from '../../store'
import { useBrowser } from './store'
import { cleanDetected, LOCAL_URL, toPlainText, UNFINISHED_ESCAPE } from './url'

/**
 * Watches every pane's output for the local URL a dev server prints ("Local: http://localhost:5173/")
 * and records it for the pane's workspace. Runs from module load, so it works while the panel is closed.
 */

/** Plain text kept per pane so a URL split across two chunks is still found. */
const KEEP = 512
/** With no more output for this long, a URL at the very end of the text is complete. */
const FLUSH_MS = 400

interface PaneScan {
  text: string
  /** Matches ending at or before this index of `text` were already reported. */
  done: number
  /** Escape sequence cut off at the end of the last chunk. */
  pendingEscape: string
  timer?: ReturnType<typeof setTimeout>
}

const scans = new Map<string, PaneScan>()

function report(paneId: string, url: string): void {
  const app = useStore.getState()
  const workspace = app.workspaces.find((w) => w.panes.some((p) => p.id === paneId))
  if (!workspace) return
  const index = workspace.panes.findIndex((p) => p.id === paneId)
  const source = `Pane ${index + 1} ${AGENT_PRESETS[workspace.panes[index].agent].label}`
  const isNew = useBrowser.getState().addDetected(workspace.id, { url, paneId, source, at: Date.now() })
  const visible = app.browserOpen && selectActiveWorkspace(app)?.id === workspace.id
  if (isNew && !visible) useBrowser.getState().setPrompt({ workspaceId: workspace.id, url, source })
}

/** Reports URLs in the pane's text; one touching the end may still be growing unless `final`. */
function scan(paneId: string, s: PaneScan, final: boolean): void {
  for (const m of s.text.matchAll(LOCAL_URL)) {
    const end = (m.index ?? 0) + m[0].length
    if (end <= s.done || (end === s.text.length && !final)) continue
    s.done = end
    const url = cleanDetected(m[0])
    if (url) report(paneId, url)
  }
  if (s.text.length > KEEP) {
    const cut = s.text.length - KEEP
    s.text = s.text.slice(cut)
    s.done = Math.max(0, s.done - cut)
  }
}

function feed(paneId: string, data: string): void {
  const s = scans.get(paneId) ?? { text: '', done: 0, pendingEscape: '' }
  scans.set(paneId, s)
  let raw = s.pendingEscape + data
  const cut = UNFINISHED_ESCAPE.exec(raw)
  s.pendingEscape = cut ? cut[0] : ''
  if (cut) raw = raw.slice(0, cut.index)
  s.text += toPlainText(raw)
  scan(paneId, s, false)
  clearTimeout(s.timer)
  s.timer = setTimeout(() => {
    scan(paneId, s, true)
    // Panes that closed never send again; drop their state once they go quiet.
    if (!useStore.getState().workspaces.some((w) => w.panes.some((p) => p.id === paneId))) scans.delete(paneId)
  }, FLUSH_MS)
}

window.api.pty.onData(feed)

// window.open / target=_blank in a preview page opens a new panel tab in the shown workspace.
window.api.browser.onPopup((url) => {
  const id = useStore.getState().activeWorkspaceId
  if (id) useBrowser.getState().openTab(id, url)
})
