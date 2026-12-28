import { useEffect, useRef } from 'react'
import type { WebviewTag } from 'electron'
import { BROWSER_PARTITION, type BrowserTab } from '@shared/features/browser'
import { useBrowser } from './store'

export interface LoadError {
  code: number
  description: string
  url: string
}

/** Live state of a tab's page; not persisted. */
export interface TabRuntime {
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error: LoadError | null
}

/** Chromium's net::ERR_ABORTED: a load replaced by another one, not a failure. */
const ERR_ABORTED = -3

/**
 * One tab's page in a `<webview>`. The element is created imperatively so React never touches its
 * attributes: re-setting `src` would navigate, and moving it in the DOM would reload it.
 */
export function WebTab({
  workspaceId,
  tab,
  active,
  onRuntime,
  onView
}: {
  workspaceId: string
  tab: BrowserTab
  active: boolean
  onRuntime: (tabId: string, patch: Partial<TabRuntime>) => void
  onView: (tabId: string, view: WebviewTag | null) => void
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const view = document.createElement('webview') as WebviewTag
    view.className = 'br-webview'
    view.setAttribute('partition', BROWSER_PARTITION)
    // Lets window.open reach the main process, which turns it into a panel tab.
    view.setAttribute('allowpopups', '')
    view.setAttribute('src', tab.url)

    let ready = false
    const update = (patch: Partial<Omit<BrowserTab, 'id'>>): void =>
      useBrowser.getState().updateTab(workspaceId, tab.id, patch)
    const nav = (): Partial<TabRuntime> =>
      ready ? { canGoBack: view.canGoBack(), canGoForward: view.canGoForward() } : {}

    view.addEventListener('dom-ready', () => {
      ready = true
      // A reload with the same title may not emit page-title-updated.
      const title = view.getTitle()
      if (title) update({ title })
      onRuntime(tab.id, nav())
    })
    view.addEventListener('did-start-loading', () => onRuntime(tab.id, { loading: true, error: null }))
    view.addEventListener('did-stop-loading', () => onRuntime(tab.id, { loading: false, ...nav() }))
    view.addEventListener('did-navigate', (e) => {
      update({ url: e.url, title: '' })
      onRuntime(tab.id, nav())
    })
    view.addEventListener('did-navigate-in-page', (e) => {
      if (!e.isMainFrame) return
      update({ url: e.url })
      onRuntime(tab.id, nav())
    })
    view.addEventListener('page-title-updated', (e) => update({ title: e.title }))
    view.addEventListener('did-fail-load', (e) => {
      if (!e.isMainFrame || e.errorCode === ERR_ABORTED) return
      update({ url: e.validatedURL, title: '' })
      onRuntime(tab.id, {
        loading: false,
        error: { code: e.errorCode, description: e.errorDescription, url: e.validatedURL }
      })
    })

    host.current?.appendChild(view)
    onView(tab.id, view)
    return () => {
      onView(tab.id, null)
      view.remove()
    }
    // Mounted once per tab: later navigation goes through the element, not through props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className={`br-page${active ? '' : ' br-page--hidden'}`}>
      <div className={`br-frame br-frame--${tab.viewport}`} ref={host} />
    </div>
  )
}
