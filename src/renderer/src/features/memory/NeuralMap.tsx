import { useEffect, useRef } from 'react'
import type { MemoryGraph } from '@shared/features/memory'
import { GROUPS, type NoteGroup } from './groups'
import { PITCH } from './layout'
import { useMapLayout } from './useMapLayout'

export interface MapHover {
  slug: string
  /** Position of the node in the map's own coordinates (CSS pixels from its top-left corner). */
  x: number
  y: number
}

interface Projected {
  i: number
  sx: number
  sy: number
  /** 0 nearest the camera, 1 farthest. */
  depth: number
  r: number
}

const CAMERA = 2.8
const TAU = Math.PI * 2

/** A small fixed starfield around the graph; it turns slower than the graph, which reads as depth. */
const STARS = Array.from({ length: 160 }, (_, i) => {
  const y = 1 - (i / 159) * 2
  const ring = Math.sqrt(1 - y * y)
  const a = i * 2.399963
  const r = 3 + ((i * 7919) % 100) / 60
  return { x: Math.cos(a) * ring * r, y: y * r, z: Math.sin(a) * ring * r, a: 0.12 + ((i * 104729) % 100) / 380 }
})

type Rgb = [number, number, number]

function parseColor(value: string, fallback: Rgb): Rgb {
  const v = value.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex) return [0, 2, 4].map((o) => parseInt(hex[1].slice(o, o + 2), 16)) as Rgb
  const rgb = /^rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(v)
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : fallback
}

const rgba = (c: Rgb, a: number): string => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t].map(Math.round) as Rgb

interface Palette {
  group: Record<NoteGroup, Rgb>
  text: Rgb
  dim: Rgb
  bg: Rgb
  edge: Rgb
  font: string
  dark: boolean
}

function readPalette(el: HTMLElement): Palette {
  const css = getComputedStyle(el)
  const get = (name: string, fallback: Rgb): Rgb => parseColor(css.getPropertyValue(name), fallback)
  const bg = get('--term-bg', [19, 20, 24])
  return {
    group: Object.fromEntries(GROUPS.map((g) => [g.group, get(g.color, [143, 134, 240])])) as Record<NoteGroup, Rgb>,
    text: get('--text', [228, 229, 235]),
    dim: get('--text-dim', [155, 158, 172]),
    bg,
    edge: get('--border-strong', [61, 64, 75]),
    font: css.getPropertyValue('--font-ui').trim() || 'system-ui, sans-serif',
    dark: bg[0] + bg[1] + bg[2] < 380
  }
}

/** Deterministic 0..1 per edge, so pulses keep their rhythm across renders. */
const hash = (i: number): number => ((Math.sin(i * 12.9898 + 78.233) * 43758.5453) % 1 + 1) % 1

/** The sidebar's icons for each kind (lucide FileText, Users, ListChecks), as paths on lucide's 24-unit grid. */
const GLYPHS: Record<NoteGroup, string[]> = {
  note: [
    'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z',
    'M14 2v5a1 1 0 0 0 1 1h5',
    'M10 9H8',
    'M16 13H8',
    'M16 17H8'
  ],
  board: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M16 3.128a4 4 0 0 1 0 7.744', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M5 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0'],
  task: ['M13 5h8', 'M13 12h8', 'M13 19h8', 'm3 17 2 2 4-4', 'm3 7 2 2 4-4']
}
let glyphPaths: Record<NoteGroup, Path2D[]> | null = null
const glyphsOf = (group: NoteGroup): Path2D[] => {
  glyphPaths ??= Object.fromEntries(Object.entries(GLYPHS).map(([g, ds]) => [g, ds.map((d) => new Path2D(d))])) as Record<NoteGroup, Path2D[]>
  return glyphPaths[group]
}

/** The kind's icon drawn inside a node, light on the lit body. */
function drawGlyph(ctx: CanvasRenderingContext2D, group: NoteGroup, x: number, y: number, size: number, alpha: number): void {
  ctx.save()
  ctx.translate(x - size / 2, y - size / 2)
  ctx.scale(size / 24, size / 24)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 2.4
  ctx.strokeStyle = `rgba(255,255,255,${(0.95 * alpha).toFixed(3)})`
  ctx.shadowColor = `rgba(0,0,0,${(0.45 * alpha).toFixed(3)})`
  ctx.shadowBlur = 2
  for (const p of glyphsOf(group)) ctx.stroke(p)
  ctx.restore()
}

function shapePath(ctx: CanvasRenderingContext2D, group: NoteGroup, x: number, y: number, r: number): void {
  ctx.beginPath()
  if (group === 'board') {
    const s = r * 1.25
    ctx.moveTo(x, y - s)
    ctx.lineTo(x + s, y)
    ctx.lineTo(x, y + s)
    ctx.lineTo(x - s, y)
    ctx.closePath()
  } else if (group === 'task') {
    const s = r * 0.92
    ctx.roundRect(x - s, y - s, s * 2, s * 2, r * 0.35)
  } else ctx.arc(x, y, r, 0, TAU)
}

/**
 * The memory as a 3D network, drawn on a canvas: notes glow like cells, links curve like fibres, and a pulse runs
 * along each link from the note that links to the one it links. Drag to turn it, scroll to zoom, double-click to
 * reset. It turns slowly by itself until you touch it (not with reduced motion).
 */
export function NeuralMap({
  graph,
  selected,
  label,
  autoRotate,
  resetKey,
  onOpen,
  onHover
}: {
  graph: MemoryGraph
  selected: string | null
  label: (slug: string, title: string) => string
  autoRotate: boolean
  /** Changing it eases the camera back to its starting view. */
  resetKey: number
  onOpen: (slug: string) => void
  onHover: (hover: MapHover | null) => void
}): JSX.Element {
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const { nodes, layout, status } = useMapLayout(graph, 3, label)
  const startYaw = layout?.startYaw ?? 0
  const initialized = useRef(false)
  const props = useRef({ selected, autoRotate, onOpen, onHover })
  props.current = { selected, autoRotate, onOpen, onHover }
  const cam = useRef({ yaw: startYaw, pitch: PITCH, zoom: 1, vyaw: 0, vpitch: 0, resetting: false, touchedAt: 0 })

  useEffect(() => {
    if (resetKey) cam.current.resetting = true
  }, [resetKey])

  useEffect(() => {
    const el = canvas.current
    const box = wrap.current
    if (!el || !box || !layout) return
    const { edges } = layout
    if (!initialized.current) {
      cam.current.yaw = startYaw
      initialized.current = true
    }
    const ctx = el.getContext('2d')
    if (!ctx) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let palette = readPalette(box)
    const scheme = window.matchMedia('(prefers-color-scheme: dark)')
    const repaint = (): void => {
      palette = readPalette(box)
    }
    scheme.addEventListener('change', repaint)

    let w = 0
    let h = 0
    const resize = (): void => {
      const dpr = window.devicePixelRatio || 1
      w = box.clientWidth
      h = box.clientHeight
      el.width = Math.round(w * dpr)
      el.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(box)

    const neighbours = nodes.map(() => new Set<number>())
    for (const [a, b] of edges) {
      neighbours[a].add(b)
      neighbours[b].add(a)
    }

    let hover = -1
    let projected: Projected[] = []
    const project = (x: number, y: number, z: number, yaw: number, pitch: number, zoom: number): { sx: number; sy: number; z: number; s: number } => {
      const cy = Math.cos(yaw)
      const sy = Math.sin(yaw)
      const cp = Math.cos(pitch)
      const sp = Math.sin(pitch)
      const x1 = x * cy - z * sy
      const z1 = x * sy + z * cy
      const y2 = y * cp - z1 * sp
      const z2 = y * sp + z1 * cp
      const s = (Math.min(w, h) * 0.4 * zoom * CAMERA) / (CAMERA + z2)
      return { sx: w / 2 + x1 * s, sy: h / 2 + y2 * s, z: z2, s }
    }

    let last = performance.now()
    let frame = 0
    const draw = (now: number): void => {
      const dt = Math.min(now - last, 64)
      last = now
      const c = cam.current
      const still = reduced.matches
      if (c.resetting) {
        c.yaw += (startYaw - c.yaw) * 0.12
        c.pitch += (PITCH - c.pitch) * 0.12
        c.zoom += (1 - c.zoom) * 0.12
        if (Math.abs(c.yaw - startYaw) + Math.abs(c.pitch - PITCH) + Math.abs(c.zoom - 1) < 0.002) c.resetting = false
      } else if (!dragging) {
        c.yaw += c.vyaw
        c.pitch = Math.max(-1.35, Math.min(1.35, c.pitch + c.vpitch))
        c.vyaw *= 0.92
        c.vpitch *= 0.92
        if (props.current.autoRotate && !still && hover < 0 && now - c.touchedAt > 2500) c.yaw += dt * 0.00011
      }

      const p = palette
      ctx.clearRect(0, 0, w, h)
      const accent = p.group.note
      const glow = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.6)
      glow.addColorStop(0, rgba(accent, p.dark ? 0.09 : 0.06))
      glow.addColorStop(1, rgba(accent, 0))
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, w, h)

      for (const s of STARS) {
        const q = project(s.x, s.y, s.z, c.yaw * 0.35, c.pitch * 0.35, 1)
        if (q.z < -CAMERA + 0.3) continue
        ctx.fillStyle = rgba(p.dim, s.a * (p.dark ? 1 : 0.6))
        ctx.fillRect(q.sx, q.sy, 1.2, 1.2)
      }

      // Sizes follow the stage, so the network fills a big window instead of floating as specks.
      const base = Math.max(Math.min(w, h) / 64, 8)
      projected = nodes.map((n, i) => {
        const q = project(n.x, n.y, n.z, c.yaw, c.pitch, c.zoom)
        const perspective = q.s / (Math.min(w, h) * 0.4 * c.zoom)
        const r = base * (0.8 + Math.min(Math.sqrt(n.degree) * 0.4, 1.1)) * perspective * Math.sqrt(c.zoom)
        return { i, sx: q.sx, sy: q.sy, depth: (q.z + 1) / 2, r: Math.max(r, 3) }
      })
      const sel = nodes.findIndex((n) => n.slug === props.current.selected)
      // Only hovering dims the rest; the selected note is marked but leaves the network lit.
      const focus = hover
      const near = (i: number): boolean => focus < 0 || i === focus || neighbours[focus].has(i)
      const fade = (depth: number): number => 1 - Math.min(Math.max(depth, 0), 1) * 0.68

      // Links: far ones first, each a gentle curve tinted from one end's colour to the other's.
      const order = edges.map((e, k) => ({ e, k, d: (projected[e[0]].depth + projected[e[1]].depth) / 2 })).sort((a, b) => b.d - a.d)
      for (const { e, k, d } of order) {
        const a = projected[e[0]]
        const b = projected[e[1]]
        const hot = focus >= 0 && (e[0] === focus || e[1] === focus)
        const alpha = (hot ? 0.95 : focus >= 0 ? 0.08 : 0.55) * fade(d)
        const mx = (a.sx + b.sx) / 2
        const my = (a.sy + b.sy) / 2
        const len = Math.hypot(b.sx - a.sx, b.sy - a.sy)
        const bend = (k % 2 ? 1 : -1) * Math.min(len * 0.14, 40)
        const cx = mx + ((b.sy - a.sy) / (len || 1)) * bend
        const cy = my - ((b.sx - a.sx) / (len || 1)) * bend
        const grad = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy)
        grad.addColorStop(0, rgba(p.group[nodes[e[0]].group], alpha))
        grad.addColorStop(1, rgba(p.group[nodes[e[1]].group], alpha))
        ctx.strokeStyle = grad
        ctx.beginPath()
        ctx.moveTo(a.sx, a.sy)
        ctx.quadraticCurveTo(cx, cy, b.sx, b.sy)
        // A wide faint stroke under a thin bright one: the fibre glows.
        ctx.globalAlpha = 0.22
        ctx.lineWidth = (hot ? 7 : 5) * (1.15 - d * 0.4)
        ctx.stroke()
        ctx.globalAlpha = 1
        ctx.lineWidth = (hot ? 2 : 1.3) * (1.15 - d * 0.4)
        ctx.stroke()

        // A signal travelling along the link, from the linking note to the linked one.
        if (still || (focus >= 0 && !hot)) continue
        const period = hot ? 1600 : 3200 + hash(k) * 3800
        const t = ((now + hash(k + 99) * period) % period) / (hot ? 900 : 1500)
        if (t > 1) continue
        const u = 1 - t
        const px = u * u * a.sx + 2 * u * t * cx + t * t * b.sx
        const py = u * u * a.sy + 2 * u * t * cy + t * t * b.sy
        const col = mix(p.group[nodes[e[0]].group], p.group[nodes[e[1]].group], t)
        const pr = base * (hot ? 1.1 : 0.75) * fade(d)
        const pg = ctx.createRadialGradient(px, py, 0, px, py, pr)
        pg.addColorStop(0, rgba(mix(col, [255, 255, 255], 0.6), 0.95 * fade(d)))
        pg.addColorStop(0.35, rgba(col, 0.6 * fade(d)))
        pg.addColorStop(1, rgba(col, 0))
        ctx.fillStyle = pg
        ctx.beginPath()
        ctx.arc(px, py, pr, 0, TAU)
        ctx.fill()
      }

      // Notes, far to near: a soft halo, then a lit body in the note's shape.
      const byDepth = [...projected].sort((a, b) => b.depth - a.depth)
      for (const q of byDepth) {
        const n = nodes[q.i]
        const col = p.group[n.group]
        const f = fade(q.depth) * (near(q.i) ? 1 : 0.22)
        const halo = ctx.createRadialGradient(q.sx, q.sy, q.r * 0.6, q.sx, q.sy, q.r * (q.i === focus ? 4.2 : 3))
        halo.addColorStop(0, rgba(col, (p.dark ? 0.34 : 0.22) * f))
        halo.addColorStop(1, rgba(col, 0))
        ctx.fillStyle = halo
        ctx.beginPath()
        ctx.arc(q.sx, q.sy, q.r * (q.i === focus ? 4.2 : 3), 0, TAU)
        ctx.fill()

        const body = ctx.createRadialGradient(q.sx - q.r * 0.4, q.sy - q.r * 0.45, q.r * 0.1, q.sx, q.sy, q.r * 1.3)
        body.addColorStop(0, rgba(mix(col, [255, 255, 255], 0.65), f))
        body.addColorStop(0.45, rgba(col, f))
        body.addColorStop(1, rgba(mix(col, [0, 0, 0], 0.45), f))
        ctx.fillStyle = body
        shapePath(ctx, n.group, q.sx, q.sy, q.r)
        ctx.fill()
        ctx.strokeStyle = rgba(mix(col, [255, 255, 255], 0.5), 0.55 * f)
        ctx.lineWidth = 1
        ctx.stroke()
        // Each kind carries its own icon, so notes, boards and task knowledge read apart even at a glance.
        if (q.r >= 7) drawGlyph(ctx, n.group, q.sx, q.sy, q.r * (n.group === 'board' ? 1.05 : 1.15), f)

        if (q.i === sel) {
          const beat = still ? 0.6 : 0.5 + Math.sin(now / 380) * 0.3
          ctx.strokeStyle = rgba(col, beat)
          ctx.lineWidth = 1.5
          ctx.beginPath()
          ctx.arc(q.sx, q.sy, q.r + 6 + (still ? 0 : Math.sin(now / 380) * 1.5), 0, TAU)
          ctx.stroke()
        }
      }

      // Names: the hovered and selected notes first, then the hovered note's neighbours, then the rest from the front
      // back. A name that would overlap one already drawn is left out; hovering a note always shows its own.
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      const rank = (q: Projected): number => (q.i === focus ? 0 : q.i === sel ? 1 : focus >= 0 && neighbours[focus].has(q.i) ? 2 : 3)
      const placed: Array<[number, number, number, number]> = []
      for (const q of [...projected].sort((a, b) => rank(a) - rank(b) || a.depth - b.depth)) {
        const n = nodes[q.i]
        const level = rank(q)
        if (level === 3 && (focus >= 0 || (nodes.length > 40 && q.depth > 0.45))) continue
        const strong = level < 2
        const text = n.label.length > 30 ? `${n.label.slice(0, 29)}…` : n.label
        ctx.font = `${strong ? 600 : 500} ${strong ? 13 : 12}px ${p.font}`
        const tw = ctx.measureText(text).width
        const y = q.sy + q.r * (n.group === 'board' ? 1.25 : 1) + 6
        const box: [number, number, number, number] = [q.sx - tw / 2 - 3, y - 2, q.sx + tw / 2 + 3, y + 16]
        if (level > 0 && placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue
        placed.push(box)
        ctx.lineWidth = 4
        ctx.lineJoin = 'round'
        ctx.strokeStyle = rgba(p.bg, 0.85)
        ctx.strokeText(text, q.sx, y)
        ctx.fillStyle = rgba(strong ? p.text : p.dim, strong ? 1 : Math.max(fade(q.depth), 0.55))
        ctx.fillText(text, q.sx, y)
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)

    // Pointer: drag turns the graph (with a little inertia), a click without a drag opens the note under it.
    let dragging = false
    let start = { x: 0, y: 0, moved: false }
    let prev = { x: 0, y: 0 }
    const pick = (x: number, y: number): number => {
      let best = -1
      let bestDepth = Infinity
      for (const q of projected) {
        if (Math.hypot(q.sx - x, q.sy - y) <= q.r + 5 && q.depth < bestDepth) {
          best = q.i
          bestDepth = q.depth
        }
      }
      return best
    }
    const local = (e: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } => {
      const rect = el.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }
    const setHover = (i: number): void => {
      if (i === hover) return
      hover = i
      el.style.cursor = i >= 0 ? 'pointer' : dragging ? 'grabbing' : 'grab'
      const q = projected.find((x) => x.i === i)
      props.current.onHover(i >= 0 && q ? { slug: nodes[i].slug, x: q.sx, y: q.sy - q.r } : null)
    }
    const down = (e: PointerEvent): void => {
      if (e.button !== 0) return
      dragging = true
      cam.current.resetting = false
      start = { ...local(e), moved: false }
      prev = { x: e.clientX, y: e.clientY }
      el.setPointerCapture(e.pointerId)
    }
    const move = (e: PointerEvent): void => {
      const pt = local(e)
      if (dragging) {
        const dx = e.clientX - prev.x
        const dy = e.clientY - prev.y
        prev = { x: e.clientX, y: e.clientY }
        if (Math.hypot(pt.x - start.x, pt.y - start.y) > 4) start.moved = true
        if (start.moved) {
          const c = cam.current
          c.yaw += dx * 0.006
          c.pitch = Math.max(-1.35, Math.min(1.35, c.pitch + dy * 0.006))
          c.vyaw = dx * 0.006
          c.vpitch = dy * 0.006
          c.touchedAt = performance.now()
          setHover(-1)
          el.style.cursor = 'grabbing'
          return
        }
      }
      setHover(pick(pt.x, pt.y))
    }
    const up = (e: PointerEvent): void => {
      if (!dragging) return
      dragging = false
      el.releasePointerCapture(e.pointerId)
      el.style.cursor = hover >= 0 ? 'pointer' : 'grab'
      if (!start.moved) {
        const i = pick(start.x, start.y)
        if (i >= 0) props.current.onOpen(nodes[i].slug)
      }
    }
    const leave = (): void => {
      if (!dragging) setHover(-1)
    }
    const wheel = (e: WheelEvent): void => {
      e.preventDefault()
      const c = cam.current
      c.resetting = false
      c.zoom = Math.max(0.45, Math.min(3.2, c.zoom * Math.exp(-e.deltaY * 0.0012)))
      c.touchedAt = performance.now()
    }
    const dbl = (e: MouseEvent): void => {
      const pt = local(e)
      if (pick(pt.x, pt.y) < 0) cam.current.resetting = true
    }
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
    el.addEventListener('pointerleave', leave)
    el.addEventListener('wheel', wheel, { passive: false })
    el.addEventListener('dblclick', dbl)
    el.style.cursor = 'grab'

    return () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
      scheme.removeEventListener('change', repaint)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      el.removeEventListener('pointerleave', leave)
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('dblclick', dbl)
      props.current.onHover(null)
    }
  }, [nodes, layout, startYaw])

  if (!layout) return <p className="mem-mapstatus" role="status">{status}</p>
  return (
    <div ref={wrap} className="mem-neural">
      <canvas ref={canvas} role="img" aria-label={`3D map of ${nodes.length} notes and ${layout.edges.length} links. Drag to turn, scroll to zoom.`} />
    </div>
  )
}
