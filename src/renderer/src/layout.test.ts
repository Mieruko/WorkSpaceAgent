import assert from 'node:assert/strict'
import test from 'node:test'
import { balancedLayout, computeRects, dockPane, dragSizes, paneIdsOf, removePane, sizesAt } from './layout'
import { MAX_PANES } from '@shared/types'

test('auto layout covers the grid and preserves pane order across all supported counts', () => {
  for (let n = 1; n <= MAX_PANES; n++) {
    const ids = Array.from({ length: n }, (_, index) => String(index))
    for (const aspect of [0.5, 1, 16 / 9, 3]) {
      const layout = balancedLayout(ids, aspect)
      assert.deepEqual(paneIdsOf(layout), ids)
      const rects = Object.values(computeRects(layout).panes)
      assert.ok(rects.every(r => r.w > 0 && r.h > 0))
      assert.ok(Math.abs(rects.reduce((sum, r) => sum + r.w * r.h, 0) - 1) < 1e-9)
    }
  }
})

test('stale drag events do not lose or duplicate panes', () => {
  const layout = removePane(balancedLayout(['a', 'b', 'c']), 'c')
  for (const zone of ['left', 'right', 'top', 'bottom', 'center'] as const) {
    assert.equal(dockPane(layout, 'a', 'c', zone), layout)
    assert.equal(dockPane(layout, 'c', 'a', zone), layout)
    assert.deepEqual(paneIdsOf(dockPane(layout, 'a', 'b', zone)).sort(), ['a', 'b'])
  }
})

test('repeated docking and dragging past boundaries keep widths positive', () => {
  let layout = balancedLayout(['a', 'b'], 2)
  for (let i = 0; i < 8; i++) {
    const id = 'new' + i
    layout = { type: 'split', dir: 'column', children: [layout!, { type: 'pane', paneId: id }], sizes: [.5, .5] }
    layout = dockPane(layout, id, 'a', 'right')
  }
  for (const boundary of computeRects(layout).splitters) {
    for (const pos of [-1, 0.5, 2]) {
      const result = dragSizes(boundary, sizesAt(layout!, boundary.path), pos)
      assert.ok(result.every(size => size > 0))
      assert.ok(Math.abs(result.reduce((a, b) => a + b) - 1) < 1e-9)
    }
  }
})
