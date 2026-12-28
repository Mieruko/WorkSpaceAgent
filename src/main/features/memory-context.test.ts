import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { MemoryStore } from './memory'
import { loadMemoryContext, MAX_MEMORY_CONTEXT, MEMORY_REMINDER, promptWithMemory, SWARM_MEMORY_HINT } from './memory-context'

async function fixture(run: (root: string, store: MemoryStore) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-memory-context-'))
  const store = new MemoryStore()
  try { await run(root, store) } finally {
    store.dispose()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('startup context contains actual project notes before an agent requests them', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'architecture', { title: 'Architecture', body: 'Electron main process owns PTYs; renderer uses IPC.' })
    await store.write(root, 'decisions', { title: 'Decisions', body: 'Use worktrees for isolated tasks.' })
    const context = await loadMemoryContext(root, '', undefined, store)
    assert.equal(context.status, 'ready')
    assert.equal(context.total, 2)
    assert.match(context.text, /Electron main process owns PTYs/)
    assert.match(context.text, /Use worktrees for isolated tasks/)
    assert.ok(context.text.includes(join(root, '.wsa/memory')))
    assert.match(context.text, /memory_search/)
    assert.match(context.text, /Open|open linked notes/)
  })
})

test('task context finds older body matches and the current task note, including deep excerpts', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'limits', { body: `${'Background information. '.repeat(200)}\nQuota dispatcher must count active swarm members.` })
    await store.write(root, 'tasks/task-1', { body: 'The current assignment owns dispatch.ts.' })
    for (let i = 0; i < 8; i++) await store.write(root, `other-${i}`, { body: 'Unrelated recent findings.' })
    const context = await loadMemoryContext(root, 'quota', 'task-1', store)
    assert.ok(context.loaded.includes('tasks/task-1'))
    assert.ok(context.loaded.includes('limits'))
    assert.match(context.text, /Quota dispatcher must count active swarm members/)
    assert.match(context.text, /earlier text omitted/)
    assert.ok(context.text.length <= MAX_MEMORY_CONTEXT)
  })
})

test('refreshes context after edits and deletions instead of keeping a stale startup snapshot', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'architecture', { body: 'Old design.' })
    assert.match((await loadMemoryContext(root, '', undefined, store)).text, /Old design/)
    await store.write(root, 'architecture', { body: 'Updated design.' })
    const fresh = await loadMemoryContext(root, '', undefined, store)
    assert.match(fresh.text, /Updated design/)
    assert.ok(!fresh.text.includes('Old design'))
    await store.remove(root, 'architecture')
    assert.equal((await loadMemoryContext(root, '', undefined, store)).status, 'empty')
  })
})

test('isolates workspace memory and never creates notes for an empty project', async () => {
  await fixture(async (first, store) => {
    await fixture(async (second) => {
      await store.write(first, 'architecture', { body: 'First project only.' })
      const context = await loadMemoryContext(second, '', undefined, store)
      assert.equal(context.status, 'empty')
      assert.equal(context.loaded.length, 0)
      assert.ok(!context.text.includes('First project only'))
      await assert.rejects(fs.stat(join(second, '.wsa')), { code: 'ENOENT' })
    })
  })
})

test('bounds large catalogs and reports excerpts without modifying their files', async () => {
  await fixture(async (root, store) => {
    for (let i = 0; i < 65; i++) await store.write(root, `note-${i}`, { title: 'Long title '.repeat(20), body: 'Details '.repeat(2000) })
    const before = await fs.readFile(join(root, '.wsa/memory/note-0.md'), 'utf8')
    const context = await loadMemoryContext(root, '', undefined, store)
    assert.equal(context.total, 65)
    assert.ok(context.text.length <= MAX_MEMORY_CONTEXT)
    assert.match(context.text, /Index abbreviated/)
    assert.match(context.text, /Excerpt truncated/)
    assert.ok(context.loaded.length > 0 && context.loaded.length <= 6)
    assert.equal(await fs.readFile(join(root, '.wsa/memory/note-0.md'), 'utf8'), before)
  })
})

test('first tasks get one MCP reminder without reading or pasting project memory', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'secret', { body: 'Private project detail must stay out of prompt input.' })
    const prompt = 'Fix `quota` and preserve $HOME.\nKeep this second line.'
    assert.equal(promptWithMemory(prompt), `${MEMORY_REMINDER}\n${prompt}`)
    assert.equal(promptWithMemory(prompt, false), prompt)
    assert.ok(!promptWithMemory(prompt).includes('Private project detail'))
    assert.ok(!promptWithMemory(prompt).includes('Automatically loaded project memory'))
    const failed = await loadMemoryContext(join(root, 'missing-directory'), '', undefined, store)
    assert.equal(failed.status, 'unavailable')
    assert.match(failed.text, /do not claim it was read/)
  })
})

test('swarm messages are verbatim even when they are the first input for a pane', () => {
  for (const prompt of [
    '[Swarm message from the user to you]\nPlease report progress.\n(Reply with send_message.)',
    '[2 swarm messages to you]\nFrom Lead:\nFix it.\n\nFrom Scout:\nDetails.',
    `[swarm task t123]\n${SWARM_MEMORY_HINT}\nTASK: Parser`,
    `[swarm review t123]\n${SWARM_MEMORY_HINT}\nReview question: Does it handle tabs?`
  ]) {
    assert.equal(promptWithMemory(prompt), prompt)
    assert.equal(promptWithMemory(prompt, false), prompt)
  }
})

test('one walk per directory and one read per note for context including excerpts', async (t) => {
  await fixture(async (root, store) => {
    const base = join(root, '.wsa/memory')
    await fs.mkdir(join(base, 'tasks'), { recursive: true })
    const slugs = ['tasks/t1', 'board', 'architecture', ...Array.from({ length: 130 }, (_, i) => 'note-' + i)]
    await Promise.all(slugs.map((slug) => fs.writeFile(join(base, slug + '.md'), '# ' + slug + '\n[[board]] Alpha beta gamma delta echo foxtrot golf hotel')))
    const walks = t.mock.method(fs, 'readdir')
    const reads = t.mock.method(fs, 'open')
    const context = await loadMemoryContext(root, 'alpha beta gamma delta echo foxtrot golf hotel', 't1', store, ['board'])
    assert.equal(context.total, slugs.length)
    assert.deepEqual(context.loaded.slice(0, 2), ['tasks/t1', 'board'])
    assert.match(context.text, /\[\[board\]\] Alpha/)
    assert.equal(walks.mock.callCount(), 2)
    assert.equal(reads.mock.callCount(), slugs.length)
    assert.equal(new Set(reads.mock.calls.map((c) => c.arguments[0])).size, slugs.length)
  })
})

test('same-size edit with restored mtime, rename, deletion, addition and failed open between queries', async (t) => {
  await fixture(async (root, store) => {
    const base = join(root, '.wsa/memory')
    await fs.mkdir(base, { recursive: true })
    const alpha = join(base, 'alpha.md')
    const time = new Date('2024-01-01T00:00:00Z')
    await fs.writeFile(alpha, '# Old\n[[beta]]')
    await fs.utimes(alpha, time, time)
    await fs.writeFile(join(base, 'beta.md'), 'will be renamed')
    await fs.writeFile(join(base, 'gone.md'), 'will be deleted')
    // A filesystem may not deliver watcher notifications.
    t.mock.method(store as unknown as { ensureWatcher(): Promise<void> }, 'ensureWatcher', async () => {})
    const before = await loadMemoryContext(root, 'old', undefined, store)
    assert.match(before.text, /Old/)
    await fs.writeFile(alpha, '# New\n[[next]]')
    await fs.utimes(alpha, time, time)
    const after = await loadMemoryContext(root, 'old', undefined, store)
    assert.match(after.text, /New/)
    assert.notEqual(after.version, before.version)
    await fs.rename(join(base, 'beta.md'), join(base, 'next.md'))
    await fs.unlink(join(base, 'gone.md'))
    await fs.writeFile(join(base, 'fresh.md'), 'new note')
    await fs.writeFile(join(base, 'denied.md'), 'unreadable')
    const open = fs.open.bind(fs)
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).endsWith('denied.md')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return open(...args)
    })
    const current = await loadMemoryContext(root, 'new', undefined, store)
    assert.deepEqual(current.loaded.sort(), ['alpha', 'fresh', 'next'])
    assert.doesNotMatch(current.text, /denied|gone|beta/)
    assert.deepEqual((await store.graph(root)).edges, [{ from: 'alpha', to: 'next' }])
    await assert.rejects(store.read(root, 'denied'), { code: 'EACCES' })
  })
})

test('context matches individual top-six searches on generated vaults, including order, excerpts and version', async () => {
  const words = 'quota account fallback session switch worktree review memory'.split(' ')
  for (const count of [44, 200, 500]) {
    await fixture(async (root, store) => {
      const base = join(root, '.wsa/memory')
      await fs.mkdir(join(base, 'tasks'), { recursive: true })
      const required = ['tasks/current', 'board', 'tasks/prior', 'architecture']
      for (let i = 0; i < count; i++) {
        const slug = required[i] ?? 'sample-' + i
        const file = join(base, slug + '.md')
        const title = words[i % 8]
        const tags = words[(i * 3) % 8]
        const body = words.filter((_, j) => (i * 7 + j * 3) % 13 < 6).join(' ')
        await fs.writeFile(file, '---\ntitle: ' + title + '\ntags: [' + tags + ']\n---\n[[board]] ' + body.repeat(i % 5 ? 3 : 500))
        await fs.utimes(file, 1700000000 + i, 1700000000 + i)
      }
      // The former reader performed list + independent searches + reads for excerpts.
      const notes = await store.list(root)
      const hits = await Promise.all(words.map((word) => store.search(root, word, 6)))
      const reference: Pick<MemoryStore, 'contextBatch'> = {
        contextBatch: async (_, tokens) => ({
          notes, hits: tokens.map((token) => hits[words.indexOf(token)]), read: (slug) => store.read(root, slug)
        })
      }
      for (const k of [1, 8]) {
        const query = words.slice(0, k).join(' ')
        const include = k === 8 ? ['board', 'tasks/prior'] : []
        const expected = await loadMemoryContext(root, query, 'current', reference, include)
        const actual = await loadMemoryContext(root, query, 'current', store, include)
        assert.equal(expected.status, 'ready')
        assert.deepEqual(actual, expected, count + ' notes, ' + k + ' keywords')
        assert.equal(actual.loaded[0], 'tasks/current')
        assert.ok(actual.text.length <= MAX_MEMORY_CONTEXT)
      }
    })
  }
})
