/// <reference types="vite/client" />
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MemoryGraph } from '@shared/features/memory'
import { groupOf } from './groups'
import { layoutKey, runLayout, type Layout } from './layout'
import FileWorker from './layout.worker?worker'
import InlineWorker from './layout.worker?worker&inline'

// The offline demo runs the whole app as a single classic inline script.
// Desktop loads a module and can use a same-origin worker under its existing CSP.
const LayoutWorker = document.currentScript && !document.currentScript.getAttribute('src') ? InlineWorker : FileWorker

type Result = { key: string; layout: Layout | null }
export type LayoutCache = Partial<Record<2 | 3, Result>>
// Provided by the workspace-keyed ProjectMemory. Switching dimensions or opening a note
// keeps one result per dimension, and changing workspace drops both.
export const MapLayouts = createContext<LayoutCache | null>(null)

export function useMapLayout(graph: MemoryGraph, dim: 2 | 3, label: (slug: string, title: string) => string) {
  const key = useMemo(() => layoutKey(graph), [graph])
  const local = useRef<LayoutCache>({})
  const cache = useContext(MapLayouts) ?? local.current
  const [result, setResult] = useState(() => cache[dim])
  useLayoutEffect(() => {
    const last = cache[dim]
    if (last?.key === key) {
      setResult(last)
      return
    }
    return runLayout(() => new LayoutWorker(), { dim, key, previous: last?.layout ?? undefined }, (layout) => {
      const next = { key, layout }
      if (layout) cache[dim] = next
      setResult(next)
    })
  }, [cache, dim, key])

  const current = result?.key === key ? result : undefined
  // Keep surviving SVG elements mounted (including keyboard focus) during incremental changes.
  const positions = current?.layout ?? (dim === 2 ? cache[dim]?.layout : undefined)
  const nodes = useMemo(() => {
    const titles = new Map(graph.nodes.map((n) => [n.slug, n.title]))
    return (positions?.nodes ?? []).filter((p) => titles.has(p.slug)).map((p) => ({
      ...p, group: groupOf(p.slug), label: label(p.slug, titles.get(p.slug)!)
    }))
  }, [graph, positions, label])
  const status = !current ? 'Arranging notes…' : !current.layout ? 'Map unavailable. Open notes from the list.' : ''
  return { nodes, layout: current?.layout, status }
}
