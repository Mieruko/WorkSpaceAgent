import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentAvailability, DockZone, Workspace } from '@shared/types'
import { useStore } from '../store'
import { useSwarms } from '../features/swarm/store'
import {
  balancedLayout,
  bestColumnCount,
  computeRects,
  dragSizes,
  getViewportAspect,
  setViewportAspect,
  sizesAt,
  type Rect,
  type Splitter
} from '../layout'
import { TerminalPane, type DragHandle } from './TerminalPane'

interface Props {
  workspace: Workspace
  visible: boolean
  availability: AgentAvailability | null
}

/** Edge band (fraction of the pane) that docks beside it; the middle swaps. */
const EDGE = 0.28

function zoneAt(e: React.DragEvent, el: HTMLElement): DockZone {
  const r = el.getBoundingClientRect()
  const fx = (e.clientX - r.left) / r.width
  const fy = (e.clientY - r.top) / r.height
  const edges: [DockZone, number][] = [
    ['left', fx],
    ['right', 1 - fx],
    ['top', fy],
    ['bottom', 1 - fy]
  ]
  const [zone, d] = edges.reduce((a, b) => (b[1] < a[1] ? b : a))
  return d < EDGE ? zone : 'center'
}

const pct = (r: Rect): React.CSSProperties => ({
  left: `${r.x * 100}%`,
  top: `${r.y * 100}%`,
  width: `${r.w * 100}%`,
  height: `${r.h * 100}%`
})

/**
 * Panes are absolutely positioned from the layout tree and always rendered in `workspace.panes`
 * order, so re-tiling only moves them: a terminal never remounts (which would kill its agent).
 * Stays mounted while hidden so agents keep running across workspace and view switches.
 */
export function AgentGrid({ workspace, visible, availability }: Props): JSX.Element {
  // Grids stay mounted between views, keeping headers live even when the swarm board is closed.
  useEffect(() => useSwarms.getState().connect(), [])
  const ref = useRef<HTMLDivElement>(null)
  const maximizedPaneId = useStore((s) => s.maximizedPaneId)
  const { dock, resizeSplit, tidy } = useStore.getState()
  const [dragging, setDragging] = useState<string | null>(null)
  const [hover, setHover] = useState<{ paneId: string; zone: DockZone } | null>(null)
  const [resizing, setResizing] = useState(false)

  const { panes: rects, splitters } = useMemo(() => computeRects(workspace.layout), [workspace.layout])
  const maximized = workspace.panes.some((p) => p.id === maximizedPaneId) ? maximizedPaneId : null

  // Track the grid's shape: tidying uses it, and an auto-arranged grid re-tiles when the
  // window changes enough to want a different number of rows.
  useEffect(() => {
    const el = ref.current
    if (!el || !visible) return
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return
      const before = getViewportAspect()
      setViewportAspect(el.clientWidth / el.clientHeight)
      const w = useStore.getState().workspaces.find((x) => x.id === workspace.id)
      if (!w?.autoArrange || w.panes.length < 2) return
      const n = w.panes.length
      if (bestColumnCount(n, before) === bestColumnCount(n)) return
      const next = balancedLayout(w.panes.map((p) => p.id))
      if (JSON.stringify(next) !== JSON.stringify(w.layout)) tidy(w.id)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible, workspace.id, tidy])

  const startResize = (s: Splitter) => (e: React.PointerEvent) => {
    const el = ref.current
    if (!el || !workspace.layout) return
    e.preventDefault()
    const box = el.getBoundingClientRect()
    let currentLayout: Workspace['layout'] | undefined = workspace.layout
    let frame = 0
    setResizing(true)
    const move = (ev: PointerEvent): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const w = useStore.getState().workspaces.find((x) => x.id === workspace.id)
        if (!el.isConnected || !w?.layout || w.layout !== currentLayout) return up()
        const pos = s.dir === 'row' ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height
        resizeSplit(w.id, s.path, dragSizes(s, sizesAt(w.layout, s.path), pos))
        currentLayout = useStore.getState().workspaces.find((x) => x.id === workspace.id)?.layout
      })
    }
    const up = (): void => {
      cancelAnimationFrame(frame)
      setResizing(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      window.removeEventListener('blur', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    window.addEventListener('blur', up)
  }

  const dragHandle = (paneId: string): DragHandle => ({
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('application/x-wsa-pane', paneId)
      // Let the browser snapshot the drag image before the drop overlays cover the grid.
      requestAnimationFrame(() => setDragging(paneId))
    },
    onDragEnd: () => {
      setDragging(null)
      setHover(null)
    }
  })

  return (
    <div
      ref={ref}
      className={`grid${resizing ? ' grid--resizing' : ''}`}
      style={{ display: visible ? 'block' : 'none' }}
    >
      {workspace.panes.map((pane, index) => {
        const rect = maximized ? (pane.id === maximized ? { x: 0, y: 0, w: 1, h: 1 } : null) : rects[pane.id]
        return (
          <div key={pane.id} className="grid__cell" style={rect ? pct(rect) : { display: 'none' }}>
            <TerminalPane
              workspace={workspace}
              pane={pane}
              index={index}
              availability={availability}
              dragHandle={workspace.panes.length > 1 && !maximized ? dragHandle(pane.id) : undefined}
              dragging={dragging === pane.id}
            />
            {dragging && dragging !== pane.id && (
              <div
                className="dropzone"
                onDragOver={(e) => {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  const zone = zoneAt(e, e.currentTarget)
                  if (hover?.paneId !== pane.id || hover.zone !== zone) setHover({ paneId: pane.id, zone })
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                  setHover((h) => (h?.paneId === pane.id ? null : h))
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  dock(workspace.id, dragging, pane.id, zoneAt(e, e.currentTarget))
                  setDragging(null)
                  setHover(null)
                }}
              >
                {hover?.paneId === pane.id && <div className={`dropzone__hint dropzone__hint--${hover.zone}`} />}
              </div>
            )}
          </div>
        )
      })}
      {!maximized &&
        splitters.map((s) => (
          <div
            key={`${s.path.join('.')}:${s.index}`}
            className={`splitter splitter--${s.dir}`}
            style={
              s.dir === 'row'
                ? { left: `${s.at * 100}%`, top: `${s.parent.y * 100}%`, height: `${s.parent.h * 100}%` }
                : { top: `${s.at * 100}%`, left: `${s.parent.x * 100}%`, width: `${s.parent.w * 100}%` }
            }
            onPointerDown={startResize(s)}
            onDoubleClick={() => tidy(workspace.id)}
            title="Drag to resize. Double-click to tidy."
          />
        ))}
    </div>
  )
}
