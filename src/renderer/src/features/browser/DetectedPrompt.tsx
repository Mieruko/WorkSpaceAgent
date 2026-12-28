import { useEffect } from 'react'
import { Globe, X } from 'lucide-react'
import { selectActiveWorkspace, useStore } from '../../store'
import { useBrowser } from './store'
import { displayUrl } from './url'
import './browser.css'

/** How long the offer stays up before it gets out of the way on its own. */
const PROMPT_MS = 15000

/**
 * Small toast offering to preview a dev server that started while the panel was closed.
 * Rendered in its own root on document.body (see index.tsx), so it does not depend on the panel.
 */
export function DetectedPrompt(): JSX.Element | null {
  const prompt = useBrowser((s) => s.prompt)
  const workspaces = useStore((s) => s.workspaces)
  const panelShowsIt = useStore(
    (s) => !!prompt && s.browserOpen && selectActiveWorkspace(s)?.id === prompt.workspaceId
  )

  useEffect(() => {
    if (!prompt) return
    const timer = setTimeout(() => useBrowser.getState().setPrompt(null), PROMPT_MS)
    return () => clearTimeout(timer)
  }, [prompt])

  // Opening the panel by any other route answers the offer too.
  useEffect(() => {
    if (panelShowsIt) useBrowser.getState().setPrompt(null)
  }, [panelShowsIt])

  if (!prompt || panelShowsIt) return null
  const workspace = workspaces.find((w) => w.id === prompt.workspaceId)
  if (!workspace) return null

  const open = (): void => {
    const app = useStore.getState()
    app.setActiveWorkspace(prompt.workspaceId)
    app.setBrowserOpen(true)
    useBrowser.getState().showUrl(prompt.workspaceId, prompt.url)
    useBrowser.getState().setPrompt(null)
  }

  return (
    <div className="br-prompt" role="status">
      <button className="br-prompt__main" onClick={open} title={`Open ${prompt.url} in the preview panel`}>
        <Globe size={15} className="br-prompt__icon" />
        <span className="br-prompt__text">
          <span className="br-prompt__title">Preview {displayUrl(prompt.url)}</span>
          <span className="br-prompt__source">
            {workspace.name} · {prompt.source}
          </span>
        </span>
        <span className="br-prompt__action">Open</span>
      </button>
      <button className="br-prompt__close" title="Dismiss" onClick={() => useBrowser.getState().setPrompt(null)}>
        <X size={13} />
      </button>
    </div>
  )
}
