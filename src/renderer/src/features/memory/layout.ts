import type { MemoryGraph } from '@shared/features/memory'

export const W = 900
export const H = 600
export const PITCH = -0.28

export interface Point {
  slug: string
  degree: number
  x: number
  y: number
  z: number
}

export interface Layout {
  nodes: Point[]
  edges: [number, number][]
  startYaw: number
}

export interface LayoutRequest {
  dim: 2 | 3
  key: string
  previous?: Layout
}

// The key doubles as the worker input. Labels, note bodies and timestamps never cross the boundary.
export function layoutKey(graph: MemoryGraph): string {
  const slugs = graph.nodes.map((n) => n.slug).sort((a, b) => a.localeCompare(b))
  const edges = graph.edges.map((e) => [e.from, e.to]).sort()
  return JSON.stringify([slugs, edges])
}

/** Each request owns its worker. A queued message can still arrive after termination. */
export function runLayout(create: () => Worker, request: LayoutRequest, done: (result: Layout | null) => void): () => void {
  let worker: Worker | undefined
  let active = true
  const stop = (): void => {
    if (!active) return
    active = false
    worker?.terminate()
  }
  const finish = (result: Layout | null): void => {
    if (!active) return
    stop()
    done(result)
  }
  try {
    worker = create()
    worker.onmessage = (event: MessageEvent<Layout>) => finish(event.data)
    worker.onerror = worker.onmessageerror = () => finish(null)
    worker.postMessage(request)
  } catch {
    finish(null)
  }
  return stop
}
