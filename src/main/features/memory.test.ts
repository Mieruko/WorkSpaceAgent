import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isValidSlug, parseLinks, type MemoryEvent } from '../../shared/features/memory'
import type { PaneConfig, Workspace } from '../../shared/types'
import { MAX_NOTE_BYTES, MemoryStore, memoryHandlers } from './memory'
import { workspaceOfPane } from './workspace-of'

async function fixture(run: (root: string, store: MemoryStore) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa memory tests '))
  const store = new MemoryStore()
  try {
    await run(root, store)
  } finally {
    store.dispose()
    const target = resolve(root)
    assert.ok(target.startsWith(resolve(tmpdir()) + sep) && target.includes('wsa memory tests '))
    await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function aliasFixture(run: (alias: string, store: MemoryStore, realRoot: string) => Promise<void>): Promise<void> {
  await fixture(async (temp, store) => {
    const workspace = join(temp, 'workspace')
    const alias = join(temp, 'alias')
    await fs.mkdir(workspace)
    const realRoot = await fs.realpath(workspace)
    await fs.symlink(realRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      assert.equal(await fs.realpath(alias), realRoot)
      await run(alias, store, realRoot)
    } finally {
      await fs.unlink(alias)
    }
  })
}

test('creates notes through a workspace alias and rejects writes through escaping directories', async () => {
  await aliasFixture(async (root, store, realRoot) => {
    await store.write(root, 'first', { body: 'Shared' })
    assert.equal((await store.read(realRoot, 'first'))?.body, 'Shared')
    const outside = join(realRoot, 'outside')
    await fs.mkdir(outside)
    await fs.symlink(outside, join(realRoot, '.wsa/memory/tasks'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.write(root, 'tasks/new', { body: 'bad' }), /escapes/)
    assert.deepEqual(await fs.readdir(outside), [])
  })
})

test('parses bounded wiki links and handles 256 KB of unclosed links quickly', () => {
  assert.deepEqual(parseLinks('[[alpha]] [[tasks/T_1|Task]] [[alpha|again]] [[ beta | ]]'), ['alpha', 'tasks/T_1', 'beta'])
  assert.deepEqual(parseLinks(`[[alpha|${'x'.repeat(201)}]] [[${' '.repeat(100)}alpha]] [[alpha|bad[label]]`), [])
  for (const body of ['[[text'.repeat(Math.ceil(MAX_NOTE_BYTES / 6)), '['.repeat(MAX_NOTE_BYTES)]) {
    const hostile = body.slice(0, MAX_NOTE_BYTES)
    const start = performance.now()
    assert.deepEqual(parseLinks(hostile), [])
    assert.ok(performance.now() - start < 100, 'Hostile links must parse in under 100 ms')
  }
})

test('creates directories lazily and round-trips front matter, body and metadata', async () => {
  await fixture(async (root, store) => {
    assert.deepEqual(await store.list(root), [])
    assert.equal(await store.read(root, 'missing'), null)
    await assert.rejects(fs.stat(join(root, '.wsa')), { code: 'ENOENT' })
    const body = '# Body heading\n\nUnicode: Tiếng Việt. [[related|Related note]]\n'
    const input = { title: 'Architecture: "quoted"\nand continued', tags: ['ipc', 'two words', 'comma, tag', 'quote "tag"', ''], body }
    const written = await store.write(root, 'architecture', input)
    const note = await store.read(root, 'architecture')
    assert.ok(note)
    assert.equal(note.title, input.title)
    assert.deepEqual(note.tags, input.tags)
    assert.equal(note.body, body)
    assert.equal(note.kind, 'note')
    assert.deepEqual(note.links, ['related'])
    assert.equal(written.size, Buffer.byteLength(await fs.readFile(join(root, '.wsa/memory/architecture.md'), 'utf8')))
    assert.ok(written.updatedAt > 0)
    assert.deepEqual(await store.list(root), [written])
    assert.equal('body' in written, false)
    assert.deepEqual(await fs.readdir(join(root, '.wsa/memory')), ['architecture.md'])
    await store.write(root, 'architecture', { body: '# Replacement\nNew body' })
    assert.equal((await store.read(root, 'architecture'))?.title, 'Replacement')
    await store.write(root, 'plain', { body: 'No heading' })
    assert.equal((await store.read(root, 'plain'))?.title, 'plain')
    const frontLikeBody = '---\ntitle: This is body content\n---\n# Real heading'
    await store.write(root, 'front-like', { body: frontLikeBody })
    assert.equal((await store.read(root, 'front-like'))?.body, frontLikeBody)
    assert.equal((await store.read(root, 'front-like'))?.title, 'Real heading')
  })
})

test('reads hand-written YAML subset and CRLF headings', async () => {
  await fixture(async (root, store) => {
    await fs.mkdir(join(root, '.wsa/memory'), { recursive: true })
    await fs.writeFile(join(root, '.wsa/memory/manual.md'), "---\r\ntitle: 'Owner''s notes'\r\ntags: [alpha, 'comma, tag', \"quoted\"]\r\n---\r\n# Heading\r\nBody\r\n")
    const note = await store.read(root, 'manual')
    assert.equal(note?.title, "Owner's notes")
    assert.deepEqual(note?.tags, ['alpha', 'comma, tag', 'quoted'])
    assert.equal(note?.body, '# Heading\r\nBody\r\n')
    await fs.writeFile(join(root, '.wsa/memory/manual.md'), 'Paragraph\r\n# First heading\r\n# Second heading\r\n')
    assert.equal((await store.read(root, 'manual'))?.title, 'First heading')
  })
})

test('deduplicates links, finds backlinks, and graphs only existing notes', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'alpha', { title: 'Alpha', body: '[[beta]] [[beta|again]] [[missing]] [[../escape]] [[tasks/T_1]]' })
    await store.write(root, 'beta', { title: 'Beta', body: '[[alpha]]' })
    await store.append(root, 'tasks/T_1', '[[alpha]]')
    assert.deepEqual((await store.read(root, 'alpha'))?.links, ['beta', 'missing', 'tasks/T_1'])
    assert.deepEqual((await store.backlinks(root, 'alpha')).map((note) => note.slug), ['beta', 'tasks/T_1'])
    assert.deepEqual((await store.backlinks(root, 'missing')).map((note) => note.slug), ['alpha'])
    assert.deepEqual(await store.graph(root), {
      nodes: [
        { slug: 'alpha', title: 'Alpha', kind: 'note' },
        { slug: 'beta', title: 'Beta', kind: 'note' },
        { slug: 'tasks/T_1', title: 'Task T_1 knowledge', kind: 'task' }
      ],
      edges: [
        { from: 'alpha', to: 'beta' }, { from: 'alpha', to: 'tasks/T_1' },
        { from: 'beta', to: 'alpha' }, { from: 'tasks/T_1', to: 'alpha' }
      ]
    })
    await store.remove(root, 'beta')
    await store.remove(root, 'beta')
    assert.equal(await store.read(root, 'beta'), null)
    assert.equal((await store.graph(root)).edges.some((edge) => edge.to === 'beta'), false)
  })
})

test('searches all tokens case-insensitively and ranks title over tags over body', async () => {
  await fixture(async (root, store) => {
    await store.write(root, 'title-match', { title: 'TOKEN guide', body: 'An architecture decision.' })
    await store.write(root, 'tag-match', { tags: ['token'], body: 'Architecture in tags.' })
    await store.write(root, 'body-match', { body: `${'Context '.repeat(60)}architecture Token details${' tail'.repeat(80)}` })
    await store.write(root, 'partial-match', { title: 'Token only', body: 'No other match.' })
    const hits = await store.search(root, 'ToKeN ARCHITECTURE')
    assert.deepEqual(hits.map((hit) => hit.slug), ['title-match', 'tag-match', 'body-match'])
    assert.ok(hits[0].score > hits[1].score && hits[1].score > hits[2].score)
    assert.match(hits[2].snippet, /architecture Token/)
    assert.ok(hits[2].snippet.length <= 222)
    assert.equal((await store.search(root, 'token architecture', 1)).length, 1)
    assert.deepEqual(await store.search(root, 'not-found'), [])
    assert.deepEqual(await store.search(root, '  '), [])
    assert.deepEqual(await store.search(root, 'token', 0), [])
  })
})

test('append creates sensible titles and preserves simultaneous entries and metadata', async () => {
  await fixture(async (root, store) => {
    await store.append(root, 'durable-findings', 'First')
    assert.equal((await store.read(root, 'durable-findings'))?.title, 'Durable findings')
    await store.append(root, 'tasks/Task_123', 'First task finding')
    assert.equal((await store.read(root, 'tasks/Task_123'))?.title, 'Task Task_123 knowledge')
    await store.write(root, 'durable-findings', { title: 'Keep title', tags: ['keep'], body: 'First\n' })
    await store.append(root, 'durable-findings', 'Second')
    assert.equal((await store.read(root, 'durable-findings'))?.body, 'First\n\nSecond')
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.append(root, 'durable-findings', `Entry ${i}.`)))
    const note = await store.read(root, 'durable-findings')
    assert.equal(note?.title, 'Keep title')
    assert.deepEqual(note?.tags, ['keep'])
    for (let i = 0; i < 12; i++) assert.equal(note?.body.split(`Entry ${i}.`).length, 2)
    await store.write(root, 'whitespace', { body: 'Markdown line break  \n' })
    await store.append(root, 'whitespace', 'Next paragraph')
    assert.equal((await store.read(root, 'whitespace'))?.body, 'Markdown line break  \n\nNext paragraph')
  })
})

test('append preserves original front matter and keeps inferred titles implicit', async () => {
  await fixture(async (root, store) => {
    await fs.mkdir(join(root, '.wsa/memory'), { recursive: true })
    const sources = [
      ['explicit', '\uFEFF---\ntitle: \'Owner\'\'s notes\'\ntags: [alpha, \'comma, tag\']\n# Keep this comment\nowner: "Ada"\ncustom:\n  - first\n  - second\n---\n# Body\n'],
      ['heading', '---\nowner: Ada\ntags: [alpha]\n---\n# Inferred heading\nBody'],
      ['bare-heading', '# Bare heading'],
      ['slug-fallback', 'No heading or front matter'],
      ['empty-title', '---\ntitle: ""\ncustom: yes\n---\n# Fallback']
    ]
    for (const [slug, source] of sources) {
      const path = join(root, `.wsa/memory/${slug}.md`)
      await fs.writeFile(path, source)
      const before = await store.read(root, slug)
      await store.append(root, slug, 'Appended')
      const separator = source.endsWith('\n') ? '\n' : '\n\n'
      assert.equal(await fs.readFile(path, 'utf8'), source + separator + 'Appended')
      const after = await store.read(root, slug)
      assert.equal(after?.title, before?.title)
      assert.deepEqual(after?.tags, before?.tags)
      assert.equal('source' in after!, false)
    }
  })
})

test('append preserves CRLF and normalizes appended paragraphs to the existing line endings', async () => {
  await fixture(async (root, store) => {
    await fs.mkdir(join(root, '.wsa/memory'), { recursive: true })
    for (const trailing of ['', '\r\n', '\r\n\r\n']) {
      const path = join(root, '.wsa/memory/crlf.md')
      const source = `---\r\nowner: Ada\r\ntags: [alpha]\r\n---\r\n# Heading\r\nBody${trailing}`
      await fs.writeFile(path, source)
      await store.append(root, 'crlf', 'First\n\nSecond\r\nThird')
      const separator = '\r\n'.repeat(2 - trailing.length / 2)
      const appended = await fs.readFile(path, 'utf8')
      assert.equal(appended, source + separator + 'First\r\n\r\nSecond\r\nThird')
      assert.equal(/(?<!\r)\n/.test(appended), false)
    }
    const path = join(root, '.wsa/memory/lf.md')
    await fs.writeFile(path, '# Heading\n')
    await store.append(root, 'lf', 'First\r\nSecond')
    assert.equal(await fs.readFile(path, 'utf8'), '# Heading\n\nFirst\nSecond')
  })
})

function savedWorkspace(root: string, panes: PaneConfig[] = []): Workspace {
  return { id: 'workspace', name: 'Workspace', path: root, panes, layout: null, autoArrange: true, tasks: [] }
}

test('all memory IPC handlers require a normalized saved workspace root', async () => {
  await fixture(async (root, store) => {
    let reads = 0
    const pauses: number[] = []
    const handlers = memoryHandlers(store, async () => {
      reads++
      return { workspaces: [savedWorkspace(root)] }
    }, async (ms) => { pauses.push(ms) })
    assert.deepEqual(await handlers['memory:list'](null, root + sep + '.'), [])
    if (process.platform === 'win32') assert.deepEqual(await handlers['memory:list'](null, root.toUpperCase()), [])
    assert.deepEqual(pauses, [])
    for (const handler of Object.values(handlers)) {
      const before = reads
      await assert.rejects(Reflect.apply(handler, null, [null, join(root, 'other'), 'alpha', { body: '' }]), /not a saved workspace/)
      assert.equal(reads - before, 5)
    }
    assert.equal(pauses.reduce((sum, ms) => sum + ms, 0), 8 * 2000)
    assert.deepEqual(await fs.readdir(root), [])
  })
})

test('memory IPC reloads state briefly for a newly added workspace', async () => {
  await fixture(async (root, store) => {
    let reads = 0
    const pauses: number[] = []
    const handlers = memoryHandlers(store, async () => ({ workspaces: ++reads < 3 ? [] : [savedWorkspace(root)] }),
      async (ms) => { pauses.push(ms) })
    await handlers['memory:write'](null, root, 'new', { body: '# New' })
    assert.equal(reads, 3)
    assert.deepEqual(pauses, [500, 500])
    assert.equal((await store.read(root, 'new'))?.title, 'New')
  })
})

test('rejects UNC and network roots in every store operation and IPC handler before loading state', async () => {
  await fixture(async (_root, store) => {
    let reads = 0
    const handlers = memoryHandlers(store, async () => { reads++; return {} })
    for (const root of ['\\\\server\\share', '//server/share', '\\\\?\\UNC\\server\\share', '//?/UNC/server/share', '\\\\server/share']) {
      const operations = [
        () => store.list(root), () => store.read(root, 'alpha'),
        () => store.write(root, 'alpha', { body: '' }), () => store.append(root, 'alpha', ''),
        () => store.remove(root, 'alpha'), () => store.search(root, ''),
        () => store.backlinks(root, 'alpha'), () => store.graph(root)
      ]
      for (const run of operations) await assert.rejects(run(), /UNC\/network/)
      for (const handler of Object.values(handlers)) {
        await assert.rejects(Reflect.apply(handler, null, [null, root, 'alpha', { body: '' }]), /UNC\/network/)
      }
    }
    assert.equal(reads, 0)
  })
})

test('workspaceOfPane returns saved panes immediately without waiting', async () => {
  const pane: PaneConfig = { id: 'pane', agent: 'codex', label: ' Owner\n* ', cwd: 'elsewhere' }
  let reads = 0
  const workspace = await workspaceOfPane('pane', {
    loadState: async () => { reads++; return { workspaces: [savedWorkspace('/project', [pane])] } },
    pause: async () => { assert.fail('Saved panes must not wait') }
  })
  assert.equal(reads, 1)
  assert.deepEqual(workspace, { workspaceId: 'workspace', root: '/project', pane, author: 'Owner   (codex)' })
})

test('rejects local roots whose real path points to a network share', async (t) => {
  await fixture(async (root, store) => {
    t.mock.method(fs, 'realpath', async () => '\\\\server\\share')
    await assert.rejects(store.list(root), /UNC\/network/)
  })
})

test('workspaceOfPane retries newly saved panes, then stops after two seconds', async () => {
  const pane: PaneConfig = { id: 'pane', agent: 'codex' }
  let reads = 0
  const pauses: number[] = []
  const workspace = await workspaceOfPane('pane', {
    loadState: async () => ({ workspaces: ++reads < 3 ? [] : [savedWorkspace('/project', [pane])] }),
    pause: async (ms) => { pauses.push(ms) }
  })
  assert.equal(workspace?.pane, pane)
  assert.equal(workspace?.root, '/project')
  assert.equal(workspace?.author, 'codex')
  assert.equal(reads, 3)
  assert.deepEqual(pauses, [500, 500])
  reads = 0
  pauses.length = 0
  assert.equal(await workspaceOfPane('missing', {
    loadState: async () => { reads++; return {} },
    pause: async (ms) => { pauses.push(ms) }
  }), null)
  assert.equal(reads, 5)
  assert.deepEqual(pauses, [500, 500, 500, 500])
})

test('rejects invalid slugs and roots on every slug-taking operation', async () => {
  await fixture(async (root, store) => {
    for (const slug of ['../escape', 'tasks/../../escape', '/absolute', 'a/b', 'tasks\\id', 'Uppercase', 'a.md', 'tasks/', 'a'.repeat(65), 'nul\0slug', 'con', 'prn', 'aux', 'nul', 'com1', 'lpt9', 'tasks/NUL']) {
      await assert.rejects(store.read(root, slug), /Invalid memory slug/)
      await assert.rejects(store.write(root, slug, { body: '' }), /Invalid memory slug/)
      await assert.rejects(store.append(root, slug, ''), /Invalid memory slug/)
      await assert.rejects(store.remove(root, slug), /Invalid memory slug/)
      await assert.rejects(store.backlinks(root, slug), /Invalid memory slug/)
    }
    await assert.rejects(store.list('relative'), /absolute existing directory/)
    await assert.rejects(store.list(join(root, 'missing')), { code: 'ENOENT' })
    await fs.writeFile(join(root, 'file'), '')
    await assert.rejects(store.list(join(root, 'file')), /absolute existing directory/)
  })
})

test('rejects Windows device names case-insensitively while keeping similar slugs', () => {
  const devices = ['con', 'prn', 'aux', 'nul', ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)]
  for (const name of devices) {
    assert.equal(isValidSlug(name), false)
    assert.equal(isValidSlug(`tasks/${name}`), false)
    assert.equal(isValidSlug(`tasks/${name.toUpperCase()}`), false)
  }
  for (const slug of ['console', 'null', 'com0', 'com10', 'lpt0', 'lpt10', 'con-notes', 'tasks/NUL_1']) {
    assert.equal(isValidSlug(slug), true)
  }
})

test('rejects escaping directory symlinks, including memory and .wsa boundaries', async () => {
  await fixture(async (root, store) => {
    const outside = join(root, 'outside')
    const memory = join(root, '.wsa/memory')
    await fs.mkdir(outside)
    await fs.mkdir(memory, { recursive: true })
    await fs.writeFile(join(outside, 'secret.md'), 'Never touch this')
    await fs.symlink(outside, join(memory, 'tasks'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.read(root, 'tasks/secret'), /escapes/)
    await assert.rejects(store.write(root, 'tasks/secret', { body: 'bad' }), /escapes/)
    await assert.rejects(store.append(root, 'tasks/new', 'bad'), /escapes/)
    await assert.rejects(store.remove(root, 'tasks/secret'), /escapes/)
    assert.deepEqual(await store.list(root), [])
    await fs.unlink(join(memory, 'tasks'))
    await fs.rmdir(memory)
    await fs.symlink(outside, memory, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.list(root), /escapes/)
    await assert.rejects(store.write(root, 'secret', { body: 'bad' }), /escapes/)
    await fs.unlink(memory)
    await fs.rmdir(join(root, '.wsa'))
    await fs.symlink(outside, join(root, '.wsa'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.list(root), /escapes/)
    await assert.rejects(store.write(root, 'secret', { body: 'bad' }), /escapes/)
    assert.equal(await fs.readFile(join(outside, 'secret.md'), 'utf8'), 'Never touch this')
    await fs.unlink(join(root, '.wsa'))
  })
})

test('rejects escaping file symlinks', async (t) => {
  await fixture(async (root, store) => {
    await fs.mkdir(join(root, '.wsa/memory'), { recursive: true })
    const secret = join(root, 'secret.md')
    await fs.writeFile(secret, 'Secret')
    try { await fs.symlink(secret, join(root, '.wsa/memory/escape.md'), 'file') } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('Windows file symlinks require Developer Mode or elevation; directory junctions are tested separately')
        return
      }
      throw error
    }
    await assert.rejects(store.read(root, 'escape'), /escapes/)
    await assert.rejects(store.write(root, 'escape', { body: 'bad' }), /escapes/)
    await assert.rejects(store.remove(root, 'escape'), /escapes/)
    assert.deepEqual(await store.list(root), [])
    assert.equal(await fs.readFile(secret, 'utf8'), 'Secret')
    await fs.unlink(join(root, '.wsa/memory/escape.md'))
  })
})

test('skips bad entries in list, search, graph and backlinks while read reports errors', async (t) => {
  await aliasFixture(async (root, store, realRoot) => {
    await store.write(root, 'good', { body: 'Useful [[target]]' })
    const memory = join(realRoot, '.wsa/memory')
    await fs.writeFile(join(memory, 'huge.md'), 'x'.repeat(MAX_NOTE_BYTES + 1))
    await fs.mkdir(join(memory, 'directory.md'))
    const outside = join(root, 'outside')
    await fs.mkdir(outside)
    await fs.symlink(outside, join(memory, 'escape.md'), process.platform === 'win32' ? 'junction' : 'dir')
    await fs.writeFile(join(memory, 'unreadable.md'), 'Hidden')
    const open = fs.open.bind(fs)
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === join(memory, 'unreadable.md')) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
      return open(...args)
    })
    assert.deepEqual((await store.list(root)).map((note) => note.slug), ['good'])
    assert.deepEqual((await store.search(root, 'useful')).map((note) => note.slug), ['good'])
    assert.deepEqual((await store.backlinks(root, 'target')).map((note) => note.slug), ['good'])
    assert.deepEqual((await store.graph(root)).nodes.map((note) => note.slug), ['good'])
    await assert.rejects(store.read(root, 'huge'), /256 KB/)
    await assert.rejects(store.read(root, 'directory'))
    await assert.rejects(store.read(root, 'escape'), /escapes/)
    await assert.rejects(store.read(root, 'unreadable'), { code: 'EACCES' })
  })
})

test('caps serialized notes at 256 KB, including UTF-8 and appended content', async () => {
  await fixture(async (root, store) => {
    const overhead = Buffer.byteLength('---\ntags: []\n---\n')
    await store.write(root, 'limit', { body: 'a'.repeat(MAX_NOTE_BYTES - overhead) })
    assert.equal((await store.read(root, 'limit'))?.size, MAX_NOTE_BYTES)
    await assert.rejects(store.write(root, 'limit', { body: 'a'.repeat(MAX_NOTE_BYTES - overhead + 1) }), /256 KB/)
    await assert.rejects(store.write(root, 'unicode', { body: 'é'.repeat(MAX_NOTE_BYTES / 2 + 1) }), /256 KB/)
    await assert.rejects(store.write(root, 'metadata', { title: 'x'.repeat(MAX_NOTE_BYTES), body: '' }), /256 KB/)
    await assert.rejects(store.append(root, 'limit', 'too much'), /256 KB/)
    assert.equal((await store.read(root, 'limit'))?.size, MAX_NOTE_BYTES)
    await fs.writeFile(join(root, '.wsa/memory/external.md'), 'x'.repeat(MAX_NOTE_BYTES + 1))
    await assert.rejects(store.read(root, 'external'), /256 KB/)
    assert.deepEqual((await fs.readdir(join(root, '.wsa/memory'))).sort(), ['external.md', 'limit.md'])
  })
})

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!check() && Date.now() < deadline) await delay(25)
  assert.ok(check(), 'Timed out waiting for a memory event')
}

test('caches parsed notes, refreshes external edits, and invalidates writes and removals', async (t) => {
  await fixture(async (root, store) => {
    await store.write(root, 'alpha', { body: '# Alpha\n[[beta]]' })
    await store.write(root, 'beta', { body: '# Beta' })
    await delay(250)
    const open = fs.open.bind(fs)
    let reads = 0
    t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      reads++
      return open(...args)
    })
    await store.list(root)
    const initial = reads
    await store.list(root)
    await store.search(root, 'alpha')
    await store.backlinks(root, 'beta')
    await store.graph(root)
    const note = await store.read(root, 'alpha')
    note!.links.push('poisoned')
    note!.tags.push('poisoned')
    assert.deepEqual((await store.read(root, 'alpha'))?.links, ['beta'])
    assert.deepEqual((await store.read(root, 'alpha'))?.tags, [])
    assert.equal(reads, initial, 'Unchanged notes must not be opened again')
    await fs.writeFile(join(root, '.wsa/memory/alpha.md'), '# Externally changed\n[[missing]]')
    assert.equal((await store.read(root, 'alpha'))?.title, 'Externally changed')
    await store.write(root, 'alpha', { body: '# Rewritten\n[[beta]]' })
    assert.equal((await store.read(root, 'alpha'))?.title, 'Rewritten')
    await store.remove(root, 'alpha')
    assert.equal(await store.read(root, 'alpha'), null)
    assert.deepEqual((await store.graph(root)).nodes.map((node) => node.slug), ['beta'])
  })
})

test('watcher events invalidate cached notes even when size and mtime are preserved', async () => {
  await fixture(async (root) => {
    const events: MemoryEvent[] = []
    const store = new MemoryStore((event) => events.push(event))
    try {
      await store.write(root, 'external', { body: '# Old' })
      const path = join(root, '.wsa/memory/external.md')
      const time = new Date('2024-01-01T00:00:00Z')
      await fs.writeFile(path, '# Old')
      await fs.utimes(path, time, time)
      await waitFor(() => events.length > 0)
      events.length = 0
      const before = await store.read(root, 'external')
      assert.equal(before?.title, 'Old')
      await fs.writeFile(path, '# New')
      await fs.utimes(path, time, time)
      await waitFor(() => events.length > 0)
      const after = await store.read(root, 'external')
      assert.equal(after?.size, before?.size)
      assert.equal(after?.updatedAt, before?.updatedAt)
      assert.equal(after?.title, 'New')
    } finally {
      store.dispose()
    }
  })
})

test('watches only direct children of ancestors and shares normalized workspace watchers', async (t) => {
  await aliasFixture(async (root, _store, realRoot) => {
    const filesystem = require('node:fs') as typeof import('node:fs')
    const watch = filesystem.watch
    const watched: Array<{ path: string; recursive: boolean }> = []
    t.mock.method(filesystem, 'watch', (...args: unknown[]) => {
      const [path, options] = args as [string, { recursive: boolean }]
      watched.push({ path: resolve(path), recursive: options.recursive })
      return Reflect.apply(watch, filesystem, args)
    })
    const store = new MemoryStore(() => {})
    try {
      await store.list(root)
      assert.deepEqual(watched, [{ path: realRoot, recursive: false }])
      await store.list(join(root, '.'))
      if (process.platform === 'win32') await store.list(root.toUpperCase())
      assert.equal(watched.length, 1)
      await fs.mkdir(join(root, '.wsa'))
      await waitFor(() => watched.some((entry) => entry.path === join(realRoot, '.wsa') && !entry.recursive))
      await fs.mkdir(join(root, '.wsa/memory'))
      await waitFor(() => watched.some((entry) => entry.path === join(realRoot, '.wsa/memory') && entry.recursive))
      assert.ok(watched.every((entry) => !entry.recursive || entry.path === join(realRoot, '.wsa/memory')))
    } finally {
      store.dispose()
    }
  })
})

test('retries transient Windows rename failures and cleans up after persistent failures', { skip: process.platform !== 'win32' }, async (t) => {
  await fixture(async (root, store) => {
    await store.write(root, 'existing', { body: 'Before' })
    const rename = fs.rename.bind(fs)
    let attempts = 0
    t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
      attempts++
      if (attempts <= 3) throw Object.assign(new Error('Temporarily busy'), { code: ['EPERM', 'EBUSY', 'EACCES'][attempts - 1] })
      return rename(...args)
    })
    await store.write(root, 'existing', { body: 'After' })
    assert.equal(attempts, 4)
    assert.equal((await store.read(root, 'existing'))?.body, 'After')
    t.mock.method(fs, 'rename', async () => {
      throw Object.assign(new Error('Still busy'), { code: 'EBUSY' })
    })
    await assert.rejects(store.write(root, 'existing', { body: 'Failed' }), { code: 'EBUSY' })
    assert.equal((await store.read(root, 'existing'))?.body, 'After')
    assert.deepEqual(await fs.readdir(join(root, '.wsa/memory')), ['existing.md'])
  })
})

test('emits debounced local and external changes, watches late-created folders, and disposes', async () => {
  await fixture(async (root) => {
    const events: MemoryEvent[] = []
    const store = new MemoryStore((event) => events.push(event))
    try {
      await store.list(root)
      await fs.mkdir(join(root, '.wsa/memory/tasks'), { recursive: true })
      await fs.writeFile(join(root, '.wsa/memory/external.md'), '# External')
      await waitFor(() => events.length > 0)
      assert.equal((await store.read(root, 'external'))?.title, 'External')
      await delay(250)
      events.length = 0
      await fs.writeFile(join(root, '.wsa/memory/tasks/task-1.md'), 'Externally edited task')
      await waitFor(() => events.some((event) => event.slugs.includes('tasks/task-1')))
      events.length = 0
      await store.write(root, 'local', { body: 'First' })
      await store.append(root, 'local', 'Second')
      await store.remove(root, 'external')
      await waitFor(() => events.some((event) => event.slugs.includes('local') && event.slugs.includes('external')))
      assert.ok(events.every((event) => event.type === 'changed' && event.root === resolve(root)))
      events.length = 0
      await fs.unlink(join(root, '.wsa/memory/tasks/task-1.md'))
      await waitFor(() => events.some((event) => event.slugs.includes('tasks/task-1')))
      store.dispose()
      events.length = 0
      await fs.writeFile(join(root, '.wsa/memory/local.md'), 'After dispose')
      await delay(250)
      assert.deepEqual(events, [])
    } finally {
      store.dispose()
    }
  })
})

test('workspace aliases use the same cached note', async (t) => {
  await aliasFixture(async (alias, store, root) => {
    await fs.mkdir(join(root, '.wsa/memory'), { recursive: true })
    await fs.writeFile(join(root, '.wsa/memory/shared.md'), '# Shared')
    const opens = t.mock.method(fs, 'open')
    assert.equal((await store.read(root, 'shared'))?.title, 'Shared')
    assert.equal((await store.search(alias, 'shared'))[0]?.slug, 'shared')
    if (process.platform === 'win32') {
      assert.equal((await store.list(root.toUpperCase()))[0]?.slug, 'shared')
      await t.test('Windows 8.3 workspace name', async (sub) => {
        const { execFileSync } = await import('node:child_process')
        const short = execFileSync('cmd.exe', ['/d', '/u', '/c', 'for %I in (.) do @echo %~fsI'], {
          cwd: root, encoding: 'utf16le'
        }).trim()
        if (short.toLowerCase() === root.toLowerCase()) return sub.skip('This volume did not generate an 8.3 name')
        assert.equal(await fs.realpath(short), root)
        assert.equal((await store.read(short, 'shared'))?.title, 'Shared')
      })
    }
    assert.equal(opens.mock.callCount(), 1)
  })
})
