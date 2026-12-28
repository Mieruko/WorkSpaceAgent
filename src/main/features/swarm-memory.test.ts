import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import type { MainContext } from '../context'
import type { Swarm, SwarmTask } from '../../shared/features/swarm'
import { MemoryStore } from './memory'
import { createMemoryToolHandler } from './memory-tools'
import { loadMemoryContext, MAX_MEMORY_CONTEXT } from './memory-context'
import { saveTaskMemory, type SwarmMemoryScope } from './swarm-memory'

async function fixture(run: (root: string, store: MemoryStore) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-swarm-memory-'))
  const store = new MemoryStore()
  try { await run(root, store) } finally {
    store.dispose()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function records(root: string): { swarm: Swarm; task: SwarmTask } {
  return {
    swarm: { id: 's1', workspaceId: 'w1', root, boardSlug: 'swarm-s1', mission: 'Improve parser',
      status: 'running', createdAt: 0, members: [] },
    task: { id: 'task-1', swarmId: 's1', title: 'Parser whitespace', spec: 'Keep operator precedence.',
      acceptance: ['parses spaces'], files: ['parser.ts'], checks: ['npm test'], dependsOn: ['base-task'],
      status: 'awaiting_lead', attempts: 1, version: 10, createdBy: 'Lead', agent: 'codex', createdAt: 0, updatedAt: 1,
      evidence: { report: 'RESULT: done\nCHANGED: parser.ts\nCHECKED: npm test passed\nNOTES: Browser unverified',
        changed: 'parser.ts', checked: 'npm test', limitations: 'Browser unverified', revision: 'rev-1', complete: true } }
  }
}

test('handoff retains findings and concurrent appends while replacing only its bounded snapshot', async () => {
  await fixture(async (root, store) => {
    const { swarm, task } = records(root)
    await store.write(root, 'tasks/task-1', { title: 'Parser findings', tags: ['parser'], body: 'Manual contract: keep [[architecture]].' })
    await Promise.all([
      saveTaskMemory(swarm, task, store),
      store.append(root, 'tasks/task-1', 'Scout: spaces include tabs.'),
      saveTaskMemory(swarm, { ...task, version: 11, checkResult: { passed: false, output: 'Tabs fail', revision: 'rev-1' } }, store),
      store.append(root, 'tasks/task-1', 'Builder: parseExpr owns precedence.')
    ])
    const note = (await store.read(root, 'tasks/task-1'))!
    assert.equal(note.title, 'Parser findings')
    assert.deepEqual(note.tags, ['parser', 'swarm-task'])
    for (const text of ['Manual contract', 'spaces include tabs', 'parseExpr owns precedence', 'App checks: failed', 'Not accepted by Lead', '[[tasks/base-task]]']) assert.ok(note.body.includes(text), text)
    assert.equal(note.body.split('<!-- wsa-task-handoff:start -->').length, 2)
    assert.equal(await store.read(root, 'architecture'), null, 'task claims do not become project-wide facts')
  })
})

test('retry and CRLF edits preserve prior report and revision without growing the handoff', async () => {
  await fixture(async (root, store) => {
    const { swarm, task } = records(root)
    task.evidence!.report += '\n## Finding\nTabs need normalization.'
    await saveTaskMemory(swarm, task, store)
    const file = join(root, '.wsa/memory/tasks/task-1.md')
    const source = await fs.readFile(file, 'utf8')
    await fs.writeFile(file, source.replace(/\n/g, '\r\n'))
    const retry = { ...task, status: 'running' as const, attempts: 0, evidence: undefined, summary: undefined, version: 12 }
    for (let i = 0; i < 4; i++) await saveTaskMemory(swarm, retry, store)
    const body = (await store.read(root, 'tasks/task-1'))!.body
    assert.match(body, /Tabs need normalization/)
    assert.match(body, /Worker revision: rev-1/)
    assert.match(body, /Source: prior findings/)
    assert.equal(body.split('<!-- wsa-task-handoff:start -->').length, 2)
    assert.ok(body.length < 4000)
  })
})

test('handoff distinguishes Lead acceptance at recorded revisions and bounds long worker output', async () => {
  await fixture(async (root, store) => {
    const { swarm, task } = records(root)
    task.evidence!.report = 'A'.repeat(100_000)
    await saveTaskMemory(swarm, task, store)
    assert.ok((await store.read(root, 'tasks/task-1'))!.body.length < 12_000)
    task.status = 'done'
    task.accepted = { by: 'Lead', at: 2, revision: 'rev-1', integratedRevision: 'root-rev', evidence: [], limitations: ['Browser not tested'] }
    task.decisions = [{ action: 'accept', by: 'Lead', at: 2, reason: 'Verified parser scope only.' }]
    await saveTaskMemory(swarm, task, store)
    const body = (await store.read(root, 'tasks/task-1'))!.body
    assert.match(body, /Lead accepted code rev-1; integrated root-rev/)
    assert.match(body, /Verified parser scope only/)
    assert.match(body, /Remaining: Browser not tested/)
    assert.match(body, /Worker report \(unverified claim\)/)
  })
})

test('a late snapshot from an earlier attempt cannot replace a newer decision', async () => {
  await fixture(async (root, store) => {
    const { swarm, task } = records(root)
    await saveTaskMemory(swarm, { ...task, version: 20, status: 'cancelled', note: 'Lead deferred this scope.' }, store)
    await saveTaskMemory(swarm, task, store)
    const body = (await store.read(root, 'tasks/task-1'))!.body
    assert.match(body, /State: cancelled/)
    assert.match(body, /Lead deferred this scope/)
    assert.match(body, /Snapshot version: 20/)
  })
})

test('MCP resolves live swarm task over saved pane task and refreshes board and prerequisite context', async () => {
  await fixture(async (root, store) => {
    const { swarm, task } = records(root)
    await saveTaskMemory(swarm, task, store)
    await store.write(root, 'swarm-s1', { body: 'Contract: parser returns an AST.' })
    await store.write(root, 'tasks/base-task', { body: 'Base tokenizer accepts tabs.' })
    for (let i = 0; i < 10; i++) await store.write(root, `unrelated-${i}`, { body: 'Other work.' })
    let scope: SwarmMemoryScope = { root, boardSlug: 'swarm-s1', taskId: task.id, query: 'tokenizer', prerequisites: ['base-task'] }
    const handler = createMemoryToolHandler({ store, scope: () => scope,
      workspace: async () => ({ workspaceId: 'w1', root, pane: { id: 'p1', agent: 'codex', taskId: 'old-kanban' }, author: 'Atlas (codex)' }) })
    const call = (name: string, args: Record<string, unknown> = {}) => handler({} as MainContext, 'p1', name, args)
    const context = (await call('memory_context'))!
    assert.ok(!context.isError)
    for (const text of ['[[tasks/task-1]]', 'Browser unverified', 'parser returns an AST', 'Base tokenizer accepts tabs']) assert.ok(context.text.includes(text), text)
    assert.doesNotMatch(context.text, /unrelated-\d|Keep operator precedence/, 'unrelated catalog and assignment already in worker prompt')
    assert.ok(context.text.length <= MAX_MEMORY_CONTEXT)
    scope = { ...scope, reviewing: true }
    const reviewMemory = (await call('memory_context'))!.text
    assert.doesNotMatch(reviewMemory, /Browser unverified/, 'the reviewer already has the worker report in the assignment prompt')
    assert.match((await call('memory_read', { slug: 'tasks/task-1' }))!.text, /Browser unverified/, 'full evidence remains available')
    assert.match((await call('task_note', { text: 'Verified tabs at parser.ts:42.' }))!.text, /tasks\/task-1/)
    assert.equal(await store.read(root, 'tasks/old-kanban'), null)
    await store.write(root, 'swarm-s1', { body: 'Updated contract: parser returns a typed AST.' })
    assert.match((await call('memory_context'))!.text, /typed AST/)
    scope = { ...scope, taskId: undefined, prerequisites: [] }
    assert.equal((await call('task_note', { text: 'No current task.' }))!.isError, true, 'returning to chat must not write to an old Kanban task')
    assert.equal(await store.read(root, 'tasks/old-kanban'), null)
  })
})

test('only a visible version from this session, task and successful snapshot can suppress repeated excerpts', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'swarm-s1', { body: 'Keep the old wire format.' })
    let taskId = 'first'
    let session = 'cli-one'
    let failRead = false
    const read = store.read.bind(store)
    store.read = async (...args) => {
      if (failRead) throw new Error('Read failed')
      return read(...args)
    }
    const handler = createMemoryToolHandler({ store, scope: () => ({ root, boardSlug: 'swarm-s1', taskId, query: 'parser', prerequisites: [] }),
      workspace: async () => ({ root, workspaceId: 'w', pane: { id: 'p', agent: 'codex' }, author: 'Worker' }) })
    const call = async (known_version?: string) => (await handler({} as MainContext, 'p', 'memory_context', { _session: session, known_version }))!
    const versionOf = (text: string): string => /^Memory version: (\w+)/.exec(text)![1]
    const first = await call()
    const version = versionOf(first.text)
    await store.write(root, 'unrelated', { body: 'Other work.' })
    assert.match((await call(version)).text, /is current/)
    assert.match((await call()).text, /Keep the old wire format/, 'client missing the excerpts always gets a full result')
    taskId = 'second'
    assert.match((await call(version)).text, /Keep the old wire format/)
    taskId = 'first'
    session = 'cli-two'
    const fresh = await call(version)
    assert.match(fresh.text, /Keep the old wire format/)
    const previous = versionOf(fresh.text)
    await store.write(root, 'swarm-s1', { body: 'Use the revised wire format.' })
    failRead = true
    const failed = await call(previous)
    assert.equal(failed.isError, true)
    assert.doesNotMatch(failed.text, /^Memory version:/)
    failRead = false
    const changed = await call(previous)
    assert.match(changed.text, /Use the revised wire format/)
    assert.match((await call(versionOf(changed.text))).text, /is current/)
  })
})

test('wrong-workspace lease cannot load another project or redirect task_note', async () => {
  await fixture(async (root, store) => {
    const handler = createMemoryToolHandler({ store,
      scope: () => ({ root: join(root, 'other-project'), boardSlug: 'foreign-board', taskId: 'foreign-task', query: '', prerequisites: [] }),
      workspace: async () => ({ workspaceId: 'w1', root, pane: { id: 'p1', agent: 'claude' }, author: 'Atlas' }) })
    assert.equal((await handler({} as MainContext, 'p1', 'task_note', { text: 'Do not misroute this.' }))!.isError, true)
    assert.equal(await store.read(root, 'tasks/foreign-task'), null)
    assert.equal((await loadMemoryContext(root, '', undefined, store)).status, 'empty')
  })
})

test('a delayed tool call keeps its original task when the pane is reassigned', async () => {
  await fixture(async (root, store) => {
    let taskId = 'first-task'
    let resume!: () => void
    const gate = new Promise<void>((resolve) => { resume = resolve })
    const handler = createMemoryToolHandler({ store,
      scope: () => ({ root, boardSlug: 'swarm-s1', taskId, query: '', prerequisites: [] }),
      workspace: async () => {
        await gate
        return { workspaceId: 'w1', root, pane: { id: 'p1', agent: 'codex' }, author: 'Atlas' }
      } })
    const pending = handler({} as MainContext, 'p1', 'task_note', { text: 'Finding from first task.' })
    taskId = 'second-task'
    resume()
    assert.match((await pending)!.text, /tasks\/first-task/)
    assert.equal(await store.read(root, 'tasks/second-task'), null)
  })
})
