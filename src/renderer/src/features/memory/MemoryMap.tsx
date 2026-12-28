import { useEffect, useMemo, useState } from 'react'
import type { MemoryGraph } from '@shared/features/memory'
import { groupInfo, type NoteGroup } from './groups'
import { H, W } from './layout'
import { useMapLayout } from './useMapLayout'

const radius = (degree: number): number => 11 + Math.min(Math.sqrt(degree) * 2.6, 9)

/** Notes are circles, swarm boards diamonds and task knowledge squares, each with its kind's icon; size grows with links. */
function Shape({ group, r }: { group: NoteGroup; r: number }): JSX.Element {
  const Icon = groupInfo(group).icon
  const icon = Math.round(r * 0.95)
  return (
    <>
      {group === 'task' ? (
        <rect className="mem-map__body" x={-r} y={-r} width={r * 2} height={r * 2} rx={r * 0.32} />
      ) : group === 'board' ? (
        <rect className="mem-map__body" x={-r * 0.9} y={-r * 0.9} width={r * 1.8} height={r * 1.8} rx={r * 0.2} transform="rotate(45)" />
      ) : (
        <circle className="mem-map__body" r={r} />
      )}
      <Icon className="mem-map__icon" x={-icon / 2} y={-icon / 2} width={icon} height={icon} strokeWidth={2.2} aria-hidden="true" />
    </>
  )
}

// Even with positions ready, mounting hundreds of SVG icons in one React commit
// can stall a frame. Keep completed elements (and their focus) as we reveal the rest.
function MapBatch({ children }: { children: (JSX.Element | null)[] }): JSX.Element {
  const batch = 100
  const [count, setCount] = useState(batch)
  useEffect(() => {
    if (count >= children.length) return
    const frame = requestAnimationFrame(() => setCount((n) => n + batch))
    return () => cancelAnimationFrame(frame)
  }, [count, children.length])
  return <>{children.slice(0, count)}</>
}

export function MemoryMap({
  graph,
  selected,
  label,
  onOpen,
  onHover
}: {
  graph: MemoryGraph
  selected: string | null
  label: (slug: string, title: string) => string
  onOpen: (slug: string) => void
  onHover: (hover: { slug: string; x: number; y: number } | null) => void
}): JSX.Element {
  const { nodes, status } = useMapLayout(graph, 2, label)
  const at = useMemo(() => new Map(nodes.map((p) => [p.slug, p])), [nodes])
  const [hover, setHover] = useState<string | null>(null)
  // Only hovering dims the rest; the selected note gets a ring but leaves the map lit.
  const focus = hover
  const near = useMemo(() => {
    const set = new Set<string>()
    if (!focus) return set
    set.add(focus)
    for (const e of graph.edges) {
      if (e.from === focus) set.add(e.to)
      if (e.to === focus) set.add(e.from)
    }
    return set
  }, [graph.edges, focus])

  const enter = (p: (typeof nodes)[number], target: SVGGElement): void => {
    setHover(p.slug)
    const svg = target.ownerSVGElement
    const box = svg?.getBoundingClientRect()
    const frame = svg?.parentElement?.getBoundingClientRect()
    if (!box || !frame) return
    // viewBox units to the map's CSS pixels (the SVG keeps its aspect ratio, centred).
    const scale = Math.min(box.width / W, box.height / H)
    const ox = box.left - frame.left + (box.width - W * scale) / 2
    const oy = box.top - frame.top + (box.height - H * scale) / 2
    onHover({ slug: p.slug, x: ox + p.x * scale, y: oy + (p.y - radius(p.degree)) * scale })
  }
  const leave = (): void => {
    setHover(null)
    onHover(null)
  }

  if (status && !nodes.length) return <p className="mem-mapstatus" role="status">{status}</p>
  return (
    <svg className={`mem-map${focus ? ' mem-map--focus' : ''}`} viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Map of linked notes">
      {status && <text x={W / 2} y={20} textAnchor="middle" className="mem-mapstatus" role="status">{status}</text>}
      <defs>
        {(['note', 'board', 'task', 'muted'] as const).map((g) => (
          <marker key={g} id={`mem-arrow-${g}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 9 5 L 0 9 z" className={`mem-map__arrow mem-map__arrow--${g}`} />
          </marker>
        ))}
      </defs>
      <MapBatch>
        {graph.edges.map((e, i) => {
          const a = at.get(e.from)
          const b = at.get(e.to)
          if (!a || !b) return null
          const hot = !!focus && (e.from === focus || e.to === focus)
          // Stop the line at the target's edge so the arrowhead shows.
          const len = Math.max(Math.hypot(b.x - a.x, b.y - a.y), 1)
          const ra = radius(a.degree) + 2
          const rb = radius(b.degree) + 4
          return (
            <line
              key={i}
              className={`mem-map__edge${hot ? ' mem-map__edge--hot' : ''}`}
              x1={a.x + ((b.x - a.x) / len) * ra}
              y1={a.y + ((b.y - a.y) / len) * ra}
              x2={b.x - ((b.x - a.x) / len) * rb}
              y2={b.y - ((b.y - a.y) / len) * rb}
              markerEnd={`url(#mem-arrow-${hot ? a.group : 'muted'})`}
            />
          )
        })}
      </MapBatch>
      <MapBatch>
        {nodes.map((p, i) => {
          const short = p.label.length > 26 ? `${p.label.slice(0, 25)}…` : p.label
          const r = radius(p.degree)
          const cls = [
            'mem-map__node',
            `mem-map__node--${p.group}`,
            selected === p.slug ? 'mem-map__node--on' : '',
            focus && !near.has(p.slug) ? 'mem-map__node--dim' : ''
          ].join(' ')
          return (
            <g
              key={p.slug}
              className={cls}
              transform={`translate(${p.x} ${p.y})`}
              style={{ animationDelay: `${Math.min(i * 25, 400)}ms` }}
              role="button"
              tabIndex={0}
              aria-label={`Open ${p.label}`}
              onClick={() => onOpen(p.slug)}
              onMouseEnter={(e) => enter(p, e.currentTarget)}
              onMouseLeave={leave}
              onFocus={(e) => enter(p, e.currentTarget)}
              onBlur={leave}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onOpen(p.slug)
                }
              }}
            >
              {selected === p.slug && <circle className="mem-map__ring" r={r + 6} />}
              <Shape group={p.group} r={r} />
              <text y={r + 16} textAnchor="middle">
                {short}
              </text>
            </g>
          )
        })}
      </MapBatch>
    </svg>
  )
}
