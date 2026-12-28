import { ArrowDownLeft, ArrowUpRight, Box, Pause, Play, RotateCcw, Square } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { MemoryGraph, MemoryNoteMeta } from '@shared/features/memory'
import { GROUPS, groupInfo, groupOf } from './groups'
import { MemoryMap } from './MemoryMap'
import { NeuralMap, type MapHover } from './NeuralMap'
import { ago } from './time'

type Dim = '3d' | '2d'
const KEY = 'wsa.memory.mapMode'

function readDim(): Dim {
  try {
    return localStorage.getItem(KEY) === '2d' ? '2d' : '3d'
  } catch {
    return '3d'
  }
}

/** The legend's mark for a kind of note: its colour and its shape, as both maps draw it. */
export function GroupMark({ shape, size = 12 }: { shape: 'circle' | 'diamond' | 'square'; size?: number }): JSX.Element {
  return (
    <svg className="mem-mark" width={size} height={size} viewBox="-6 -6 12 12" aria-hidden="true">
      {shape === 'circle' ? <circle r={4.6} /> : shape === 'square' ? <rect x={-4.4} y={-4.4} width={8.8} height={8.8} rx={2} /> : <rect x={-3.8} y={-3.8} width={7.6} height={7.6} rx={1} transform="rotate(45)" />}
    </svg>
  )
}

/** The Map: every note and link, in 3D (a turning network) or 2D (a flat diagram), with a legend and a hover card. */
export function MapView({
  graph,
  notes,
  selected,
  label,
  onOpen
}: {
  graph: MemoryGraph
  notes: MemoryNoteMeta[]
  selected: string | null
  label: (slug: string, title: string) => string
  onOpen: (slug: string) => void
}): JSX.Element {
  const [dim, setDim] = useState<Dim>(readDim)
  const [spin, setSpin] = useState(true)
  const [resetKey, setResetKey] = useState(0)
  const [hover, setHover] = useState<MapHover | null>(null)

  const choose = (next: Dim): void => {
    setDim(next)
    setHover(null)
    try {
      localStorage.setItem(KEY, next)
    } catch {
      // the choice just isn't remembered
    }
  }

  const counts = useMemo(() => {
    const out = new Map<string, { out: number; in: number }>()
    for (const n of graph.nodes) out.set(n.slug, { out: 0, in: 0 })
    for (const e of graph.edges) {
      const a = out.get(e.from)
      const b = out.get(e.to)
      if (a) a.out++
      if (b) b.in++
    }
    return out
  }, [graph])
  const meta = useMemo(() => new Map(notes.map((n) => [n.slug, n])), [notes])
  const perGroup = useMemo(() => GROUPS.map((g) => ({ ...g, n: graph.nodes.filter((x) => groupOf(x.slug) === g.group).length })).filter((g) => g.n > 0), [graph])
  const orphans = useMemo(() => [...counts.values()].filter((c) => c.in + c.out === 0).length, [counts])

  const card = hover && (() => {
    const node = graph.nodes.find((n) => n.slug === hover.slug)
    if (!node) return null
    const g = groupInfo(groupOf(node.slug))
    const c = counts.get(node.slug)
    const m = meta.get(node.slug)
    return (
      <div className="mem-hovercard" style={{ left: hover.x, top: hover.y, '--group-color': `var(${g.color})` } as React.CSSProperties} role="status">
        <span className="mem-hovercard__kind">
          <GroupMark shape={g.shape} size={10} /> {g.one}
        </span>
        <strong className="mem-hovercard__title">{label(node.slug, node.title)}</strong>
        <span className="mem-hovercard__meta">
          <ArrowUpRight size={11} aria-hidden="true" /> {c?.out ?? 0}
          <ArrowDownLeft size={11} aria-hidden="true" /> {c?.in ?? 0}
          {m && <span>· updated {ago(m.updatedAt)}</span>}
        </span>
        <span className="mem-hovercard__hint">Click to open</span>
      </div>
    )
  })()

  return (
    <div className="mem-mapview">
      <div className={`mem-mapframe mem-mapframe--${dim}`}>
        {dim === '3d' ? (
          <NeuralMap graph={graph} selected={selected} label={label} autoRotate={spin} resetKey={resetKey} onOpen={onOpen} onHover={setHover} />
        ) : (
          <MemoryMap graph={graph} selected={selected} label={label} onOpen={onOpen} onHover={setHover} />
        )}
        {card}

        <div className="mem-maptools">
          <div className="mem-seg" role="radiogroup" aria-label="Map style">
            <button type="button" role="radio" aria-checked={dim === '3d'} className="mem-seg__opt" onClick={() => choose('3d')}>
              <Box size={13} aria-hidden="true" /> 3D
            </button>
            <button type="button" role="radio" aria-checked={dim === '2d'} className="mem-seg__opt" onClick={() => choose('2d')}>
              <Square size={13} aria-hidden="true" /> 2D
            </button>
          </div>
          {dim === '3d' && (
            <>
              <button type="button" className="mem-tool" onClick={() => setSpin((s) => !s)} title={spin ? 'Stop turning' : 'Turn slowly'} aria-label={spin ? 'Stop turning' : 'Turn slowly'} aria-pressed={spin}>
                {spin ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
              </button>
              <button type="button" className="mem-tool" onClick={() => setResetKey((k) => k + 1)} title="Reset view" aria-label="Reset view">
                <RotateCcw size={13} aria-hidden="true" />
              </button>
            </>
          )}
        </div>

        <p className="mem-mapstats">
          <strong>{graph.nodes.length}</strong> notes · <strong>{graph.edges.length}</strong> links
          {orphans > 0 && <> · {orphans} unlinked</>}
        </p>

        <div className="mem-maplegend">
          <ul aria-label="Legend">
            {perGroup.map((g) => (
              <li key={g.group} style={{ '--group-color': `var(${g.color})` } as React.CSSProperties}>
                <GroupMark shape={g.shape} />
                <g.icon size={13} className="mem-maplegend__icon" aria-hidden="true" />
                {g.label}
                <span className="mem-maplegend__n">{g.n}</span>
              </li>
            ))}
          </ul>
          <p className="mem-maplegend__keys">
            {dim === '3d' ? (
              <>Bigger = more links · pulses run from a note to the note it links · drag to turn, scroll to zoom</>
            ) : (
              <>Bigger = more links · arrows point from a note to the note it links</>
            )}
          </p>
        </div>
      </div>

      {/* The 3D canvas cannot be tabbed through; the 2D nodes can. */}
      {dim === '3d' && (
        <ul className="sr-only" aria-label="Notes on the map">
          {graph.nodes.map((n) => (
            <li key={n.slug}>
              <button type="button" onClick={() => onOpen(n.slug)}>
                Open {label(n.slug, n.title)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
