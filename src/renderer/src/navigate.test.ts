import assert from 'node:assert/strict'
import { before, beforeEach, test } from 'node:test'
import type { Workspace } from '@shared/types'
import { useStore } from './store'

// The terminal registry subscribes to output while it loads.
Object.assign(globalThis, { requestAnimationFrame: () => 0, window: { api: { pty: { onData: () => () => {} } } } })
let openTarget: typeof import('./navigate').openTarget
let useTarget: typeof import('./navigate').useTarget
before(async () => { ({ openTarget, useTarget } = await import('./navigate')) })
const workspace = (id: string): Workspace => ({
  id, name: id, path: '/' + id, layout: null, autoArrange: true, panes: [{ id: id + '-pane', agent: 'codex' }],
  tasks: [{ id: id + '-task', title: 't', description: '', status: 'review', createdAt: 0, updatedAt: 0 }]
})

beforeEach(() => {
  useStore.setState({ workspaces: [workspace('a'), workspace('b')], activeWorkspaceId: 'a', view: 'quota', focusedPaneId: null, maximizedPaneId: null, accountsOpen: false })
  useTarget.setState({ target: null })
})

test('opens the exact item in another workspace without changing any task', () => {
  const before = useStore.getState().workspaces
  const target = { kind: 'task', workspaceId: 'b', taskId: 'b-task', review: true } as const
  assert.equal(openTarget(target), true)
  const s = useStore.getState()
  assert.deepEqual([s.activeWorkspaceId, s.view, useTarget.getState().target], ['b', 'kanban', target])
  assert.equal(s.workspaces, before)
  assert.equal(openTarget({ kind: 'pane', workspaceId: 'a', paneId: 'a-pane' }), true)
  assert.deepEqual([useStore.getState().activeWorkspaceId, useStore.getState().view, useStore.getState().focusedPaneId], ['a', 'agents', 'a-pane'])
  assert.equal(useTarget.getState().target, null)
})

test('an item that is gone leaves the user where they are', () => {
  assert.equal(openTarget({ kind: 'pane', workspaceId: 'b', paneId: 'closed' }), false)
  assert.equal(openTarget({ kind: 'task', workspaceId: 'b', taskId: 'deleted' }), false)
  assert.equal(openTarget({ kind: 'swarm', workspaceId: 'removed', swarmId: 's' }), false)
  assert.deepEqual([useStore.getState().activeWorkspaceId, useStore.getState().view], ['a', 'quota'])
})

test('going somewhere else forgets an item that has not appeared yet', () => {
  openTarget({ kind: 'routine', workspaceId: 'a', routineId: 'r' })
  assert.equal(useTarget.getState().target?.kind, 'routine')
  useStore.getState().setView('memory')
  assert.equal(useTarget.getState().target, null)
  openTarget({ kind: 'account' })
  assert.equal(useStore.getState().accountsOpen, true)
  assert.equal(useTarget.getState().target?.kind, 'account')
  useStore.getState().setAccountsOpen(false)
  assert.equal(useTarget.getState().target, null)
})
