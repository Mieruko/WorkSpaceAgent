import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MemoryGraph } from '@shared/features/memory'
import { layoutKey, runLayout } from './layout'
import { computeLayout } from './forces'

const graph: MemoryGraph = {
  nodes: Array.from({ length: 20 }, (_, i) => ({ slug: 'note-' + i, title: 'Title ' + i, kind: 'note' })),
  edges: Array.from({ length: 19 }, (_, i) => ({ from: 'note-' + i, to: 'note-' + (i + 1) }))
}

test('layout identity ignores titles and input order, but includes links and slugs', () => {
  const key = layoutKey(graph)
  assert.equal(layoutKey({ nodes: graph.nodes.map((n) => ({ ...n, title: 'Edited' })).reverse(), edges: [...graph.edges].reverse() }), key)
  assert.notEqual(layoutKey({ ...graph, edges: graph.edges.slice(1) }), key)
  assert.notEqual(layoutKey({ ...graph, nodes: graph.nodes.slice(1) }), key)
})

for (const dim of [2, 3] as const) {
  test(dim + 'D retains the neighbourhood and camera after adding a linked note', () => {
    const previous = computeLayout({ dim, key: layoutKey(graph) })
    const next = computeLayout({ dim, key: layoutKey({
      nodes: [...graph.nodes, { slug: 'added', title: 'Added', kind: 'note' }],
      edges: [...graph.edges, { from: 'added', to: 'note-1' }]
    }), previous })
    assert.equal(next.startYaw, previous.startYaw)
    assert.equal(next.nodes.length, 21)
    assert.equal(next.nodes.find((n) => n.slug === 'note-1')?.degree, 3)
    for (const p of previous.nodes) {
      const q = next.nodes.find((n) => n.slug === p.slug)!
      assert.ok(Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z) <= (dim === 2 ? 12 : 0.08))
    }
  })
}

test('cancellation drops late worker results and closes each worker once, including successful completion', () => {
  const request = { dim: 2 as const, key: layoutKey(graph) }
  const data = computeLayout(request)
  for (const cancelled of [true, false]) {
    let closed = 0
    let delivered = 0
    const worker = { postMessage() {}, terminate() { closed++ } } as unknown as Worker
    const stop = runLayout(() => worker, request, () => delivered++)
    const late = worker.onmessage!.bind(worker)
    if (cancelled) stop()
    late({ data } as MessageEvent)
    stop()
    assert.equal(delivered, cancelled ? 0 : 1)
    assert.equal(closed, 1)
  }
})
