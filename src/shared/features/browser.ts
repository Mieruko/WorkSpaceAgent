/** Session partition of every preview webview, kept apart from the app's own session. */
export const BROWSER_PARTITION = 'persist:wsa-browser'

/** Width the page is rendered at: the full panel, or a centred tablet/phone frame. */
export type BrowserViewport = 'desktop' | 'tablet' | 'mobile'

export interface BrowserTab {
  id: string
  /** Empty for a new tab that has not navigated anywhere yet. */
  url: string
  title: string
  viewport: BrowserViewport
}

export interface WorkspaceBrowser {
  tabs: BrowserTab[]
  activeTabId: string | null
  /** Last page shown in this workspace, offered again once every tab is closed. */
  lastUrl: string | null
}

/** Contents of browser.json in the user data folder. */
export interface BrowserPersisted {
  workspaces: Record<string, WorkspaceBrowser>
}

/** window.api.browser — the renderer-facing API of the browser feature, implemented in src/preload/features/browser.ts. */
export interface BrowserApi {
  load: () => Promise<BrowserPersisted>
  save: (state: BrowserPersisted) => void
  /** Opens an http(s) URL in the system browser. */
  openExternal: (url: string) => void
  /** A preview page asked for a new window (window.open, target=_blank); open it as a panel tab. */
  onPopup: (cb: (url: string) => void) => () => void
}
