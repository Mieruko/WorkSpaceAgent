import { create } from 'zustand'
import type { BrowserTab, WorkspaceBrowser } from '@shared/features/browser'
import { useStore } from '../../store'
import { serverKey } from './url'

/** A local URL a dev server printed in one of the workspace's panes. */
export interface DetectedUrl {
  url: string
  paneId: string
  /** Who printed it, e.g. "Pane 2 Claude Code". */
  source: string
  /** Last time it was printed; bumps when the server restarts. */
  at: number
}

export interface DetectedPrompt {
  workspaceId: string
  url: string
  source: string
}

interface BrowserStore {
  loaded: boolean
  workspaces: Record<string, WorkspaceBrowser>
  /** Newest first, per workspace. Not persisted: last session's servers are gone. */
  detected: Record<string, DetectedUrl[]>
  /** Offer to open the preview for a URL detected while the panel was closed. */
  prompt: DetectedPrompt | null

  hydrate: (workspaces: Record<string, WorkspaceBrowser>) => void
  openTab: (workspaceId: string, url: string) => string
  closeTab: (workspaceId: string, tabId: string) => void
  activateTab: (workspaceId: string, tabId: string) => void
  updateTab: (workspaceId: string, tabId: string, patch: Partial<Omit<BrowserTab, 'id'>>) => void
  /** Focuses a tab already showing this server, or opens one. */
  showUrl: (workspaceId: string, url: string) => void
  /** Returns true when the URL was not known yet. */
  addDetected: (workspaceId: string, entry: DetectedUrl) => boolean
  dismissDetected: (workspaceId: string, url: string) => void
  setPrompt: (prompt: DetectedPrompt | null) => void
}

export const EMPTY_WORKSPACE: WorkspaceBrowser = { tabs: [], activeTabId: null, lastUrl: null }
export const NO_DETECTED: DetectedUrl[] = []

const uid = (): string => crypto.randomUUID()

const isRealPage = (url: string): boolean => url !== '' && url !== 'about:blank'

export const useBrowser = create<BrowserStore>((set, get) => {
  const mapWorkspace = (id: string, fn: (w: WorkspaceBrowser) => WorkspaceBrowser): void =>
    set((s) => ({ workspaces: { ...s.workspaces, [id]: fn(s.workspaces[id] ?? EMPTY_WORKSPACE) } }))

  return {
    loaded: false,
    workspaces: {},
    detected: {},
    prompt: null,

    hydrate: (workspaces) => set({ workspaces, loaded: true }),

    openTab: (workspaceId, url) => {
      const tab: BrowserTab = { id: uid(), url, title: '', viewport: 'desktop' }
      mapWorkspace(workspaceId, (w) => ({
        tabs: [...w.tabs, tab],
        activeTabId: tab.id,
        lastUrl: isRealPage(url) ? url : w.lastUrl
      }))
      return tab.id
    },
    closeTab: (workspaceId, tabId) =>
      mapWorkspace(workspaceId, (w) => {
        const index = w.tabs.findIndex((t) => t.id === tabId)
        const tabs = w.tabs.filter((t) => t.id !== tabId)
        const activeTabId =
          w.activeTabId === tabId ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : w.activeTabId
        return { ...w, tabs, activeTabId }
      }),
    activateTab: (workspaceId, tabId) => mapWorkspace(workspaceId, (w) => ({ ...w, activeTabId: tabId })),
    updateTab: (workspaceId, tabId, patch) =>
      mapWorkspace(workspaceId, (w) => ({
        ...w,
        tabs: w.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
        lastUrl: patch.url && isRealPage(patch.url) ? patch.url : w.lastUrl
      })),
    showUrl: (workspaceId, url) => {
      const w = get().workspaces[workspaceId] ?? EMPTY_WORKSPACE
      const existing = w.tabs.find((t) => t.url && serverKey(t.url) === serverKey(url))
      const blank = w.tabs.find((t) => t.id === w.activeTabId && !t.url)
      if (existing) get().activateTab(workspaceId, existing.id)
      else if (blank) get().updateTab(workspaceId, blank.id, { url })
      else get().openTab(workspaceId, url)
    },

    addDetected: (workspaceId, entry) => {
      const list = get().detected[workspaceId] ?? NO_DETECTED
      const key = serverKey(entry.url)
      const known = list.find((d) => serverKey(d.url) === key)
      // A re-print keeps the first-seen address (e.g. localhost over 127.0.0.1) but moves to the front.
      const next = known ? { ...known, paneId: entry.paneId, source: entry.source, at: entry.at } : entry
      set((s) => ({
        detected: { ...s.detected, [workspaceId]: [next, ...list.filter((d) => d !== known)] }
      }))
      return !known
    },
    dismissDetected: (workspaceId, url) =>
      set((s) => ({
        detected: {
          ...s.detected,
          [workspaceId]: (s.detected[workspaceId] ?? NO_DETECTED).filter((d) => d.url !== url)
        }
      })),
    setPrompt: (prompt) => set({ prompt })
  }
})

/* ---------- persistence: browser.json via the main process ---------- */

window.api.browser.load().then(
  (s) => useBrowser.getState().hydrate(s.workspaces ?? {}),
  () => useBrowser.getState().hydrate({})
)

let saveTimer: ReturnType<typeof setTimeout> | undefined
useBrowser.subscribe((s, prev) => {
  if (!s.loaded || s.workspaces === prev.workspaces) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    const app = useStore.getState()
    const all = useBrowser.getState().workspaces
    // Drop workspaces that were removed from the app (only once the app's own state is loaded).
    const workspaces = app.loaded
      ? Object.fromEntries(Object.entries(all).filter(([id]) => app.workspaces.some((w) => w.id === id)))
      : all
    window.api.browser.save({ workspaces })
  }, 400)
})
