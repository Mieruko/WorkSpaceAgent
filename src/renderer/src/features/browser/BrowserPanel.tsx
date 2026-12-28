import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent } from 'react'
import type { WebviewTag } from 'electron'
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  ExternalLink,
  Globe,
  Monitor,
  PanelRightClose,
  Plus,
  RotateCw,
  Smartphone,
  Tablet,
  TriangleAlert,
  X
} from 'lucide-react'
import type { BrowserViewport } from '@shared/features/browser'
import type { Workspace } from '@shared/types'
import { useStore } from '../../store'
import { EMPTY_WORKSPACE, NO_DETECTED, useBrowser, type DetectedUrl } from './store'
import { displayUrl, isWebUrl, normalizeInput, portOf, serverKey } from './url'
import { WebTab, type LoadError, type TabRuntime } from './WebTab'
import './browser.css'

const WIDTH_KEY = 'wsa.browser.width'
const MIN_WIDTH = 320
/** Room always left for the sidebar and the agent grid. */
const MAIN_RESERVE = 360

const clampWidth = (w: number, sidebarWidth = 0): number => Math.max(MIN_WIDTH, Math.min(w, window.innerWidth - MAIN_RESERVE - sidebarWidth))

/** Panel width, dragged from the left edge and remembered across sessions. */
function usePanelWidth() {
  const sidebarOpen = useStore(s => s.sidebarOpen)
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY))
    return saved > 0 ? saved : Math.round(window.innerWidth * 0.38)
  })
  const [dragging, setDragging] = useState(false)
  const [maxWidth, setMaxWidth] = useState(() => clampWidth(window.innerWidth))
  const clamp = (value: number): number => Math.min(maxWidth, clampWidth(value))

  useEffect(() => {
    const onResize = (): void => setMaxWidth(clampWidth(window.innerWidth, document.querySelector('.sidebar')?.getBoundingClientRect().width))
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [sidebarOpen])

  const start = (e: PointerEvent): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = e.currentTarget.parentElement?.clientWidth ?? clamp(width)
    let latest = startWidth
    setDragging(true)
    const move = (ev: globalThis.PointerEvent): void => {
      latest = clamp(startWidth + startX - ev.clientX)
      setWidth(latest)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDragging(false)
      localStorage.setItem(WIDTH_KEY, String(latest))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const resize = (next: number): void => {
    setWidth(clamp(next))
    localStorage.setItem(WIDTH_KEY, String(clamp(next)))
  }
  return { width: clamp(width), maxWidth, startResize: start, resizing: dragging, resize }
}

const VIEWPORTS: { id: BrowserViewport; label: string; Icon: typeof Monitor }[] = [
  { id: 'desktop', label: 'Desktop (full width)', Icon: Monitor },
  { id: 'tablet', label: 'Tablet (768px)', Icon: Tablet },
  { id: 'mobile', label: 'Mobile (390px)', Icon: Smartphone }
]

const IDLE: TabRuntime = { loading: false, canGoBack: false, canGoForward: false, error: null }

/** Detected URLs already auto-opened once, so closing that tab does not bring it straight back. */
const autoOpened = new Set<string>()

/** Right-hand preview panel (built-in browser). Shown while the store's `browserOpen` is true. */
export function BrowserPanel({ workspace }: { workspace: Workspace }): JSX.Element {
  const wsId = workspace.id
  const loaded = useBrowser((s) => s.loaded)
  const state = useBrowser((s) => s.workspaces[wsId]) ?? EMPTY_WORKSPACE
  const detected = useBrowser((s) => s.detected[wsId]) ?? NO_DETECTED
  const { openTab, closeTab, activateTab, updateTab, showUrl } = useBrowser.getState()
  const { width, maxWidth, startResize, resizing, resize } = usePanelWidth()

  const views = useRef(new Map<string, WebviewTag>())
  const [runtime, setRuntime] = useState<Record<string, TabRuntime>>({})
  const runtimeRef = useRef(runtime)
  runtimeRef.current = runtime

  const onRuntime = useCallback((tabId: string, patch: Partial<TabRuntime>) => {
    setRuntime((r) => ({
      ...r,
      [tabId]: { ...IDLE, ...r[tabId], ...patch }
    }))
  }, [])
  const onView = useCallback((tabId: string, view: WebviewTag | null) => {
    if (view) {
      views.current.set(tabId, view)
      return
    }
    views.current.delete(tabId)
    setRuntime(({ [tabId]: _gone, ...rest }) => rest)
  }, [])

  const activeTab = state.tabs.find((t) => t.id === state.activeTabId)
  const activeTabElement = useRef<HTMLDivElement>(null)
  useEffect(() => {
    activeTabElement.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [state.activeTabId])
  const live = activeTab ? runtime[activeTab.id] : undefined
  const view = activeTab ? views.current.get(activeTab.id) : undefined

  const navigate = useCallback(
    (tabId: string, url: string) => {
      const target = views.current.get(tabId)
      onRuntime(tabId, { error: null })
      useBrowser.getState().updateTab(wsId, tabId, { url })
      if (!target) return
      try {
        // Rejects when the page fails; did-fail-load already shows that.
        target.loadURL(url).catch(() => {})
      } catch {
        // Not attached yet (before dom-ready): setting src navigates too.
        target.src = url
      }
    },
    [wsId, onRuntime]
  )

  // No tab open and a dev server just showed up: preview it straight away.
  const newest = detected[0]
  useEffect(() => {
    if (!loaded || !newest || state.tabs.some((t) => t.url)) return
    const key = `${wsId}|${serverKey(newest.url)}`
    if (autoOpened.has(key)) return
    autoOpened.add(key)
    showUrl(wsId, newest.url)
  }, [loaded, wsId, newest, state.tabs, showUrl])

  // A server printing its URL again (it came up, or restarted) retries the tabs that failed on it.
  useEffect(() => {
    if (!newest) return
    for (const [tabId, r] of Object.entries(runtimeRef.current))
      if (r.error && portOf(r.error.url) === portOf(newest.url)) navigate(tabId, r.error.url)
  }, [newest?.at, navigate]) // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- address field ----------
  const urlField = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const shownUrl = activeTab?.url ?? ''
  const shownTabId = useRef(activeTab?.id)
  useEffect(() => {
    // Switching tabs replaces a half-typed address; otherwise typing wins over navigation.
    const switched = shownTabId.current !== activeTab?.id
    shownTabId.current = activeTab?.id
    if (editing && !switched) return
    setDraft(shownUrl === 'about:blank' ? '' : shownUrl)
    setInvalid(false)
  }, [shownUrl, activeTab?.id, editing])

  const submit = (e: FormEvent): void => {
    e.preventDefault()
    const url = normalizeInput(draft)
    if (!url) {
      setInvalid(true)
      return
    }
    if (!activeTab) openTab(wsId, url)
    else if (!activeTab.url) updateTab(wsId, activeTab.id, { url })
    else navigate(activeTab.id, url)
    setEditing(false)
    urlField.current?.blur()
  }

  const closePreview = (): void => {
    useStore.getState().setBrowserOpen(false)
    document.querySelector<HTMLButtonElement>('[aria-label="Hide browser preview"]')?.focus()
  }

  const newTab = (): void => {
    openTab(wsId, '')
    setTimeout(() => urlField.current?.focus(), 0)
  }

  const reloadOrStop = (): void => {
    if (!view || !activeTab) return
    if (live?.loading) view.stop()
    else if (live?.error) navigate(activeTab.id, live.error.url)
    else view.reload()
  }

  const toggleDevTools = (): void => {
    if (!view) return
    if (view.isDevToolsOpened()) view.closeDevTools()
    else view.openDevTools()
  }

  return (
    <aside className="br-panel" style={{ width }} aria-label="Browser preview">
      <div
        className={`br-resize${resizing ? ' br-resize--active' : ''}`}
        onPointerDown={startResize}
        title="Drag or use the arrow keys to resize"
        role="separator" aria-orientation="vertical" aria-label="Browser width" tabIndex={0}
        aria-valuemin={MIN_WIDTH} aria-valuemax={maxWidth} aria-valuenow={width}
        onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          const current = e.currentTarget.parentElement?.clientWidth ?? width
          resize(current + (e.key === 'ArrowLeft' ? 24 : -24))
        }}
      />

      <div className="br-tabs">
        <div className="br-tabs__list">
          {state.tabs.map((t) => (
            <div
              key={t.id}
              ref={t.id === state.activeTabId ? activeTabElement : null}
              className={`br-tab${t.id === state.activeTabId ? ' br-tab--active' : ''}`}
              title={t.url || 'New tab'}
              onClick={() => activateTab(wsId, t.id)}
              onAuxClick={(e) => e.button === 1 && closeTab(wsId, t.id)}
            >
              {runtime[t.id]?.loading ? (
                <span className="br-tab__spinner" />
              ) : runtime[t.id]?.error ? (
                <TriangleAlert size={12} className="br-tab__icon br-tab__icon--error" />
              ) : (
                <Globe size={12} className="br-tab__icon" />
              )}
              <button type="button" className="br-tab__title" aria-pressed={t.id === state.activeTabId}>
                {t.title || (isWebUrl(t.url) ? displayUrl(t.url) : 'New tab')}
              </button>
              <button
                className="br-tab__close"
                title="Close tab"
                onClick={(e) => {
                  e.stopPropagation()
                  closeTab(wsId, t.id)
                  requestAnimationFrame(() => urlField.current?.focus())
                }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="icon-btn br-icon" title="New tab" onClick={newTab}>
            <Plus size={14} />
          </button>
        </div>
        <button
          className="icon-btn br-icon"
          title="Close preview"
          onClick={closePreview}
        >
          <PanelRightClose size={15} />
        </button>
      </div>

      <div className="br-toolbar">
        <button className="icon-btn br-icon" title="Back" disabled={!live?.canGoBack} onClick={() => view?.goBack()}>
          <ArrowLeft size={15} />
        </button>
        <button
          className="icon-btn br-icon"
          title="Forward"
          disabled={!live?.canGoForward}
          onClick={() => view?.goForward()}
        >
          <ArrowRight size={15} />
        </button>
        <button
          className="icon-btn br-icon"
          title={live?.loading ? 'Stop' : 'Reload'}
          disabled={!view}
          onClick={reloadOrStop}
        >
          {live?.loading ? <X size={15} /> : <RotateCw size={14} />}
        </button>
        <form className="br-url" onSubmit={submit}>
          <input
            ref={urlField}
            aria-label="Address or search"
            aria-invalid={invalid}
            className={`br-url__input${invalid ? ' br-url__input--invalid' : ''}`}
            value={draft}
            placeholder="localhost:3000"
            spellCheck={false}
            title={invalid ? 'Only http and https addresses can be opened' : undefined}
            onChange={(e) => {
              setDraft(e.target.value)
              setInvalid(false)
            }}
            onFocus={(e) => {
              setEditing(true)
              e.target.select()
            }}
            onBlur={() => {
              setEditing(false)
              setInvalid(false)
            }}
            onKeyDown={e => {
              if (e.key !== 'Escape') return
              e.preventDefault()
              e.stopPropagation()
              e.currentTarget.closest('aside')?.querySelector<HTMLButtonElement>('[title="Close preview"]')?.focus()
            }}
          />
        </form>
        <div className="br-seg" role="group" aria-label="Viewport">
          {VIEWPORTS.map(({ id, label, Icon }) => (
            <button
              key={id}
              className={`br-seg__btn${(activeTab?.viewport ?? 'desktop') === id ? ' br-seg__btn--active' : ''}`}
              title={label}
              aria-pressed={activeTab?.viewport === id}
              disabled={!activeTab}
              onClick={() => activeTab && updateTab(wsId, activeTab.id, { viewport: id })}
            >
              <Icon size={13} />
            </button>
          ))}
        </div>
        <button
          className="icon-btn br-icon"
          title="Open in external browser"
          disabled={!activeTab || !isWebUrl(activeTab.url)}
          onClick={() => activeTab && window.api.browser.openExternal(activeTab.url)}
        >
          <ExternalLink size={14} />
        </button>
        <button className="icon-btn br-icon" title="Developer tools" disabled={!view} onClick={toggleDevTools}>
          <Bug size={14} />
        </button>
      </div>

      {detected.length > 0 && (
        <div className="br-detected">
          {detected.map((d) => (
            <DetectedChip
              key={d.url}
              entry={d}
              current={!!activeTab?.url && serverKey(activeTab.url) === serverKey(d.url)}
              onOpen={() => showUrl(wsId, d.url)}
              onDismiss={() => useBrowser.getState().dismissDetected(wsId, d.url)}
            />
          ))}
        </div>
      )}

      {invalid && <p className="br-validation" role="alert">Use an http or https address.</p>}
      <div className="br-viewport">
        {state.tabs
          .filter((t) => t.url)
          .map((t) => (
            <WebTab
              key={`${wsId}:${t.id}`}
              workspaceId={wsId}
              tab={t}
              active={t.id === state.activeTabId}
              onRuntime={onRuntime}
              onView={onView}
            />
          ))}
        {!activeTab?.url && (
          <StartPage
            detected={detected}
            lastUrl={state.lastUrl}
            onOpen={(url) => (activeTab ? updateTab(wsId, activeTab.id, { url }) : openTab(wsId, url))}
          />
        )}
        {activeTab && live?.error && (
          <ErrorView error={live.error} onRetry={() => navigate(activeTab.id, live.error!.url)} />
        )}
        {live?.loading && <div className="br-progress" />}
        {/* Webviews swallow pointer events, which would stall the resize drag over them. */}
        {resizing && <div className="br-shield" />}
      </div>
    </aside>
  )
}

function DetectedChip({
  entry,
  current,
  onOpen,
  onDismiss
}: {
  entry: DetectedUrl
  current: boolean
  onOpen: () => void
  onDismiss: () => void
}): JSX.Element {
  return (
    <div className={`br-chip${current ? ' br-chip--current' : ''}`} title={`Open ${entry.url}`}>
      <button className="br-chip__main" onClick={onOpen}>
        <span className="br-chip__dot" />
        <span className="br-chip__url">{displayUrl(entry.url)}</span>
        <span className="br-chip__source">· {entry.source}</span>
      </button>
      <button className="br-chip__close" title="Dismiss" onClick={onDismiss}>
        <X size={11} />
      </button>
    </div>
  )
}

function StartPage({
  detected,
  lastUrl,
  onOpen
}: {
  detected: DetectedUrl[]
  lastUrl: string | null
  onOpen: (url: string) => void
}): JSX.Element {
  return (
    <div className="br-start">
      <Globe size={28} className="br-start__icon" />
      <div className="br-start__title">Preview what your agents are building</div>
      <p className="br-start__hint">
        When a dev server in any pane prints its local address, it shows up here. You can also type an address
        above.
      </p>
      {detected.length > 0 && (
        <div className="br-start__list">
          {detected.map((d) => (
            <button key={d.url} className="br-start__item" onClick={() => onOpen(d.url)}>
              <span className="br-chip__dot" />
              <span className="br-start__url">{displayUrl(d.url)}</span>
              <span className="br-start__source">{d.source}</span>
            </button>
          ))}
        </div>
      )}
      {lastUrl && !detected.some((d) => serverKey(d.url) === serverKey(lastUrl)) && (
        <button className="br-start__item br-start__item--last" onClick={() => onOpen(lastUrl)}>
          <RotateCw size={12} />
          <span className="br-start__url">Reopen {displayUrl(lastUrl)}</span>
        </button>
      )}
    </div>
  )
}

const ERR_CONNECTION_REFUSED = -102

function isLocal(url: string): boolean {
  try {
    return /^(localhost|127\.|\[::1\]$)|\.localhost$/.test(new URL(url).hostname)
  } catch {
    return false
  }
}

function ErrorView({ error, onRetry }: { error: LoadError; onRetry: () => void }): JSX.Element {
  let host = error.url
  try {
    host = new URL(error.url).host
  } catch {
    // keep the raw URL
  }
  const refused = error.code === ERR_CONNECTION_REFUSED
  const title = refused
    ? isLocal(error.url)
      ? `Nothing is running on ${host} yet`
      : `${host} refused to connect`
    : `Couldn't load ${host}`
  const hint =
    refused && isLocal(error.url)
      ? 'Start the dev server in a pane. The preview reloads when it prints this address.'
      : error.description
  return (
    <div className="br-error">
      <TriangleAlert size={26} className="br-error__icon" />
      <div className="br-error__title">{title}</div>
      <p className="br-error__hint">{hint}</p>
      <code className="br-error__code">{error.description || `Error ${error.code}`}</code>
      <button className="btn" onClick={onRetry}>
        Try again
      </button>
    </div>
  )
}
