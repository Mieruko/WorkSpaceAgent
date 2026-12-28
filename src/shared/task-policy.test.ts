import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Task, Workspace } from './types'
import { blockedReason, completionError, dependencyError } from './task-policy'

const task = (id: string, dependsOn: string[] = []): Task => ({ id, title: id, description: '', status: 'todo', dependsOn, createdAt: 0, updatedAt: 0 })
const workspace = (tasks: Task[]): Workspace => ({ id: 'w', name: 'w', path: '.', tasks, panes: [], layout: null, autoArrange: true })

test('dependencies wait for completion and merge, including missing prerequisites', () => {
  const a = task('a')
  const b = task('b', ['a'])
  const w = workspace([a, b])
  assert.match(blockedReason(w, b)!, /Waiting for: a/)
  a.status = 'done'
  assert.equal(blockedReason(w, b), undefined)
  a.worktree = { path: '.', branch: 'a', baseBranch: 'main', baseCommit: 'abc', repositoryPath: '.' }
  assert.match(blockedReason(w, b)!, /Merge first/)
  a.worktree.mergedCommit = 'def'
  assert.equal(blockedReason(w, b), undefined)
  assert.match(blockedReason(workspace([b]), b)!, /deleted/)
})

test('rejects direct and transitive cycles but permits shared prerequisites', () => {
  const tasks = [task('a'), task('b', ['a']), task('c', ['b']), task('d', ['a'])]
  assert.match(dependencyError(tasks, 'a', ['a'])!, /cycle/)
  assert.match(dependencyError(tasks, 'a', ['c'])!, /cycle/)
  assert.equal(dependencyError(tasks, 'd', ['b', 'c']), undefined)
  assert.match(dependencyError(tasks, 'd', ['missing'])!, /existing/)
})

test('isolated tasks without a checkout cannot complete or unblock dependents', () => {
  const prerequisite: Task = { ...task('a'), isolated: true }
  const dependent = task('b', ['a'])
  assert.match(completionError(prerequisite)!, /Review and merge/)
  prerequisite.status = 'done'
  assert.match(blockedReason(workspace([prerequisite, dependent]), dependent)!, /Merge first: a/)
  prerequisite.worktree = { path: '.', branch: 'a', baseBranch: 'main', baseCommit: 'abc', repositoryPath: '.', mergedCommit: 'def' }
  assert.equal(completionError(prerequisite), undefined)
  assert.equal(blockedReason(workspace([prerequisite, dependent]), dependent), undefined)
})

test('completion requires checks, acceptance, and integration; manual review stays available', () => {
  const t = task('t')
  assert.equal(completionError(t), undefined)
  t.checkCommands = ['npm test']
  assert.match(completionError(t)!, /pass/)
  t.verification = { status: 'passed', results: [] }
  t.checklist = [{ id: 'i', text: 'Reviewed', done: false }]
  assert.match(completionError(t)!, /checklist/)
  t.checklist[0].done = true
  t.worktree = { path: '.', branch: 'a', baseBranch: 'main', baseCommit: 'abc', repositoryPath: '.' }
  assert.match(completionError(t)!, /merge/)
  t.worktree.mergedCommit = 'def'
  assert.equal(completionError(t), undefined)
})
