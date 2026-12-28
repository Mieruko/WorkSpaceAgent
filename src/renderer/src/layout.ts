import type { DockZone, LayoutNode, SplitDir } from '@shared/types'

/** Fractions of the grid area, 0–1. */
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Splitter {
  /** Child indexes from the root to the split this boundary belongs to. */
  path: number[]
  /** The boundary sits between children `index` and `index + 1`. */
  index: number
  dir: SplitDir
  /** The split's own rect, needed to turn a pointer position into new sizes. */
  parent: Rect
  /** Position of the boundary: x for a row split, y for a column split. */
  at: number
}

/** Terminals read best in cells a bit wider than tall. */
const IDEAL_CELL_ASPECT = 1.6
export const MIN_SIZE = 0.08

let viewportAspect = 16 / 9

/** Width / height of the grid area, kept current by the grid so tidying fits the window. */
export function setViewportAspect(aspect: number): void {
  if (Number.isFinite(aspect) && aspect > 0) viewportAspect = aspect
}

export function getViewportAspect(): number {
  return viewportAspect
}

const pane = (paneId: string): LayoutNode => ({ type: 'pane', paneId })

function split(dir: SplitDir, children: LayoutNode[], sizes?: number[]): LayoutNode {
  if (children.length === 1) return children[0]
  return { type: 'split', dir, children, sizes: sizes ?? children.map(() => 1 / children.length) }
}

/** Column count whose cells come closest to the ideal terminal shape. */
export function bestColumnCount(n: number, aspect = viewportAspect): number {
  let best = 1
  let bestScore = Infinity
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    if ((cols - 1) * rows >= n) continue // an empty column
    const cellAspect = (aspect * rows) / cols
    const score = Math.abs(Math.log(cellAspect / IDEAL_CELL_ASPECT))
    if (score < bestScore - 1e-9) {
      best = cols
      bestScore = score
    }
  }
  return best
}

/**
 * Columns of stacked panes, as BridgeMind tiles them. When panes don't divide evenly the
 * earlier columns hold fewer, so the first agents stay tall: 3 → 1 | 2, 5 → 1 | 2 | 2.
 */
export function balancedLayout(paneIds: string[], aspect = viewportAspect): LayoutNode | null {
  const n = paneIds.length
  if (n === 0) return null
  const cols = bestColumnCount(n, aspect)
  const base = Math.floor(n / cols)
  const extra = n % cols
  const colNodes: LayoutNode[] = []
  let i = 0
  for (let c = 0; c < cols; c++) {
    const count = base + (c >= cols - extra ? 1 : 0)
    colNodes.push(split('column', paneIds.slice(i, i + count).map(pane)))
    i += count
  }
  return split('row', colNodes)
}

export function paneIdsOf(node: LayoutNode | null): string[] {
  if (!node) return []
  if (node.type === 'pane') return [node.paneId]
  return node.children.flatMap(paneIdsOf)
}

/** Collapses single-child splits and folds a child split into a parent of the same direction. */
function normalize(node: LayoutNode): LayoutNode {
  if (node.type === 'pane') return node
  const children: LayoutNode[] = []
  const sizes: number[] = []
  node.children.forEach((child, i) => {
    const c = normalize(child)
    if (c.type === 'split' && c.dir === node.dir) {
      c.children.forEach((gc, j) => {
        children.push(gc)
        sizes.push(node.sizes[i] * c.sizes[j])
      })
    } else {
      children.push(c)
      sizes.push(node.sizes[i])
    }
  })
  if (children.length === 1) return children[0]
  const total = sizes.reduce((a, b) => a + b, 0)
  return { type: 'split', dir: node.dir, children, sizes: sizes.map((s) => s / total) }
}

export function removePane(node: LayoutNode | null, paneId: string): LayoutNode | null {
  if (!node) return null
  if (node.type === 'pane') return node.paneId === paneId ? null : node
  const kept: { child: LayoutNode; size: number }[] = []
  node.children.forEach((child, i) => {
    const c = removePane(child, paneId)
    if (c) kept.push({ child: c, size: node.sizes[i] })
  })
  if (kept.length === 0) return null
  return normalize({
    type: 'split',
    dir: node.dir,
    children: kept.map((k) => k.child),
    sizes: kept.map((k) => k.size)
  })
}

export function replacePaneId(node: LayoutNode | null, from: string, to: string): LayoutNode | null {
  if (!node) return null
  if (node.type === 'pane') return node.paneId === from ? pane(to) : node
  return { ...node, children: node.children.map((c) => replacePaneId(c, from, to)!) }
}

export function swapPanes(node: LayoutNode | null, a: string, b: string): LayoutNode | null {
  if (!node) return null
  if (node.type === 'pane') {
    if (node.paneId === a) return pane(b)
    if (node.paneId === b) return pane(a)
    return node
  }
  return { ...node, children: node.children.map((c) => swapPanes(c, a, b)!) }
}

/** Splits `targetId`'s cell and puts `newId` on the given side of it. */
function placeBeside(node: LayoutNode, targetId: string, newId: string, zone: Exclude<DockZone, 'center'>): LayoutNode {
  if (node.type === 'pane') {
    if (node.paneId !== targetId) return node
    const dir: SplitDir = zone === 'left' || zone === 'right' ? 'row' : 'column'
    const before = zone === 'left' || zone === 'top'
    return split(dir, before ? [pane(newId), node] : [node, pane(newId)], [0.5, 0.5])
  }
  return normalize({ ...node, children: node.children.map((c) => placeBeside(c, targetId, newId, zone)) })
}

export function dockPane(node: LayoutNode | null, sourceId: string, targetId: string, zone: DockZone): LayoutNode | null {
  if (!node || sourceId === targetId) return node
  // A pane may close between dragstart and drop. Never remove or duplicate its neighbor.
  const ids = paneIdsOf(node)
  if (!ids.includes(sourceId) || !ids.includes(targetId)) return node
  if (zone === 'center') return swapPanes(node, sourceId, targetId)
  const without = removePane(node, sourceId)
  if (!without) return node
  return placeBeside(without, targetId, sourceId, zone)
}

/** Adds a pane by halving the biggest cell along its longer side, leaving the rest untouched. */
export function insertPane(node: LayoutNode | null, paneId: string, aspect = viewportAspect): LayoutNode {
  if (!node) return pane(paneId)
  const { panes } = computeRects(node)
  let target = ''
  let bestArea = -1
  for (const [id, r] of Object.entries(panes)) {
    if (r.w * r.h > bestArea + 1e-9) {
      target = id
      bestArea = r.w * r.h
    }
  }
  const r = panes[target]
  const wide = r.w * aspect >= r.h
  return placeBeside(node, target, paneId, wide ? 'right' : 'bottom')
}

export function setSizesAt(node: LayoutNode, path: number[], sizes: number[]): LayoutNode {
  if (node.type === 'pane') return node
  if (path.length === 0) return { ...node, sizes }
  const [head, ...rest] = path
  return { ...node, children: node.children.map((c, i) => (i === head ? setSizesAt(c, rest, sizes) : c)) }
}

export function sizesAt(node: LayoutNode, path: number[]): number[] {
  let n = node
  for (const i of path) if (n.type === 'split') n = n.children[i]
  return n.type === 'split' ? n.sizes : []
}

/**
 * New sizes for a split when its boundary `index` is dragged to `pos`, a fraction of the whole
 * grid along the split's axis. The two neighbours trade space; everything else stays put.
 */
export function dragSizes(s: Splitter, sizes: number[], pos: number): number[] {
  const start = s.dir === 'row' ? s.parent.x : s.parent.y
  const span = s.dir === 'row' ? s.parent.w : s.parent.h
  const local = (pos - start) / span
  const before = sizes.slice(0, s.index).reduce((a, b) => a + b, 0)
  const pair = sizes[s.index] + sizes[s.index + 1]
  // Repeated docking can make the whole pair narrower than the normal minimum.
  const min = Math.min(MIN_SIZE, pair / 2)
  const first = Math.min(Math.max(local - before, min), pair - min)
  const next = [...sizes]
  next[s.index] = first
  next[s.index + 1] = pair - first
  return next
}

export function computeRects(
  node: LayoutNode | null,
  rect: Rect = { x: 0, y: 0, w: 1, h: 1 },
  path: number[] = [],
  out: { panes: Record<string, Rect>; splitters: Splitter[] } = { panes: {}, splitters: [] }
): { panes: Record<string, Rect>; splitters: Splitter[] } {
  if (!node) return out
  if (node.type === 'pane') {
    out.panes[node.paneId] = rect
    return out
  }
  let offset = 0
  node.children.forEach((child, i) => {
    const size = node.sizes[i]
    const childRect =
      node.dir === 'row'
        ? { x: rect.x + offset * rect.w, y: rect.y, w: size * rect.w, h: rect.h }
        : { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: size * rect.h }
    computeRects(child, childRect, [...path, i], out)
    offset += size
    if (i < node.children.length - 1) {
      const at = node.dir === 'row' ? rect.x + offset * rect.w : rect.y + offset * rect.h
      out.splitters.push({ path, index: i, dir: node.dir, parent: rect, at })
    }
  })
  return out
}
