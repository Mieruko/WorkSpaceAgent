import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TaskRunner } from './task-runner'
import { fixture, git } from './task-runner.fixture'

test('lists every kind of change with line counts and reads one file at a time', async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'keep me.txt'), 'one\ntwo\nthree\nfour\nfive\n')
    await fs.writeFile(join(root, 'gone.txt'), 'bye\n')
    await fs.writeFile(join(root, 'image.bin'), Buffer.from([1, 0, 2]))
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'More files')
    const worktree = await runner.prepare(root, 'changes')
    const at = (name: string): string => join(worktree.path, name)
    await fs.writeFile(at('value.txt'), 'changed\nadded line\n')
    await fs.rm(at('gone.txt'))
    await fs.writeFile(at('image.bin'), Buffer.from([1, 0, 3]))
    await git(worktree.path, 'mv', 'keep me.txt', 'tên mới.txt')
    await fs.writeFile(at('new [1].md'), 'a\nb')
    await fs.writeFile(at('empty.md'), '')
    await fs.writeFile(at('new.bin'), Buffer.from([0, 1]))

    const set = await runner.changes(root, { worktree })
    assert.equal(set.source, 'worktree')
    assert.equal(set.base, worktree.baseCommit)
    assert.equal(set.head, worktree.baseCommit)
    assert.equal(set.revision, await runner.snapshot(worktree.path))
    assert.notEqual(set.revision, set.head)
    assert.equal(set.omitted, 0)
    assert.deepEqual(Object.fromEntries(set.files.map(({ path, version, ...rest }) => { assert.ok(version, path); return [path, rest] })), {
      'empty.md': { status: 'added', added: 0, removed: 0 },
      'gone.txt': { status: 'deleted', added: 0, removed: 1 },
      'image.bin': { status: 'modified', binary: true },
      'new [1].md': { status: 'added', added: 2, removed: 0 },
      'new.bin': { status: 'added', binary: true },
      'tên mới.txt': { status: 'renamed', from: 'keep me.txt', added: 0, removed: 0 },
      'value.txt': { status: 'modified', added: 2, removed: 1 }
    })
    assert.match((await runner.fileDiff(root, { worktree }, 'value.txt')).patch, /-original\n\+changed\n\+added line/)
    assert.match((await runner.fileDiff(root, { worktree }, 'new [1].md')).patch, /@@ -0,0 \+1,2 @@\n\+a\n\+b$/)
    const image = set.files.find((file) => file.path === 'image.bin')!
    assert.deepEqual(await runner.fileDiff(root, { worktree }, 'image.bin'), { path: 'image.bin', patch: '', binary: true, truncated: undefined, version: image.version })
    assert.equal((await runner.fileDiff(root, { worktree }, 'new.bin')).binary, true)
    // The renderer names a path; it must not become a way to read other files.
    for (const path of ['../value.txt', join(root, 'value.txt'), 'image.txt']) await assert.rejects(runner.fileDiff(root, { worktree }, path), /no longer part/)
  })
})

test('a long file is cut after a whole line and marked, and long lists say how much is left out', async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'value.txt'), 'a fairly long changed line\n'.repeat(40_000))
    await fs.writeFile(join(root, 'long.txt'), 'another long line\n'.repeat(40_000))
    for (const path of ['value.txt', 'long.txt']) {
      const diff = await runner.fileDiff(root, {}, path)
      assert.equal(diff.truncated, true, path)
      assert.match(diff.patch, /line$/, path)
    }
    assert.equal((await runner.changes(root)).files.find((file) => file.path === 'long.txt')?.added, 40_000)
    await fs.mkdir(join(root, 'many'))
    await Promise.all(Array.from({ length: 2_010 }, (_, i) => fs.writeFile(join(root, 'many', `${i}.txt`), 'x\n')))
    const set = await runner.changes(root)
    assert.equal(set.files.length, 2_000)
    assert.equal(set.omitted, 12)
  })
})

test('files reached through a link that leaves the project are named but never read, and block merging', async () => fixture(async (root, runner) => {
  const outside = await fs.mkdtemp(join(tmpdir(), 'wsa-outside-'))
  try {
    await fs.writeFile(join(outside, 'secret.txt'), 'OUTSIDE-MARKER\n')
    const worktree = await runner.prepare(root, 'linked')
    await fs.mkdir(join(worktree.path, 'docs'))
    await fs.writeFile(join(worktree.path, 'docs', 'inside.txt'), 'inside\n')
    await fs.symlink(outside, join(worktree.path, 'link'), 'junction')
    await fs.symlink(join(worktree.path, 'docs'), join(worktree.path, 'near'), 'junction')
    const set = await runner.changes(root, { worktree })
    const linked = set.files.filter((file) => file.path.startsWith('link'))
    assert.equal(linked.length, 1)
    for (const file of set.files) {
      const { patch, outside: blocked } = await runner.fileDiff(root, { worktree }, file.path)
      assert.doesNotMatch(patch, /OUTSIDE-MARKER/)
      // POSIX Git records the link itself; Windows Git walks into a junction.
      assert.equal(Boolean(blocked), file.path === 'link/secret.txt')
      assert.equal(Boolean(file.outside), file.path === 'link/secret.txt')
    }
    // The combined text goes to the Lead and into review prompts.
    for (const text of [(await runner.review(root, worktree)).diff, (await runner.rootDiff(worktree.path, ['link', 'near', 'docs']))!]) {
      assert.doesNotMatch(text, /OUTSIDE-MARKER/)
      assert.match(text, /\+inside/)
    }
    if (linked[0].path !== 'link/secret.txt') return
    assert.match((await runner.review(root, worktree)).diff, /^Not shown, linked from outside the project: link\n/)
    await assert.rejects(runner.merge(root, worktree, 'linked', set.revision!, []), /link\/secret\.txt.*outside the project/)
    // Committing the files on the task branch does not make them reviewable.
    await git(worktree.path, 'add', '--all')
    await git(worktree.path, 'commit', '-m', 'linked')
    const committed = await runner.changes(root, { worktree })
    assert.equal(committed.files.find((file) => file.path === 'link/secret.txt')?.outside, true)
    const { diff } = await runner.review(root, worktree)
    assert.doesNotMatch(diff, /OUTSIDE-MARKER/)
    assert.match(diff, /linked from outside the project: link\n[\s\S]*\+inside/)
    await assert.rejects(runner.merge(root, worktree, 'linked', committed.revision!, []), /outside the project/)
    assert.equal(await git(root, 'rev-list', '--count', 'HEAD'), '1')
  } finally { await fs.rm(outside, { recursive: true, force: true }) }
}))

test('a project in a subfolder of its repository lists its own paths and notices every edit', async () => fixture(async (root, runner) => {
  const project = join(root, 'packages', 'app')
  await fs.mkdir(project, { recursive: true })
  await fs.writeFile(join(project, 'f.txt'), 'one\n')
  await fs.writeFile(join(root, 'shared.txt'), 'one\n')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'project')
  await fs.writeFile(join(project, 'f.txt'), 'two\n')
  await fs.writeFile(join(project, 'new.txt'), 'new\n')
  const first = await runner.changes(project)
  assert.deepEqual(first.files.map((file) => [file.path, file.status, file.added]), [['f.txt', 'modified', 1], ['new.txt', 'added', 1]])
  assert.match((await runner.fileDiff(project, {}, 'f.txt')).patch, /\+two/)
  await fs.writeFile(join(project, 'f.txt'), 'three\n')
  const second = await runner.changes(project)
  assert.notEqual(second.revision, first.revision)
  // Checks may use code elsewhere in the repository.
  await fs.writeFile(join(root, 'shared.txt'), 'two\n')
  const third = await runner.snapshot(project)
  assert.notEqual(third, second.revision)
  await fs.writeFile(join(root, 'shared.txt'), 'three\n')
  assert.notEqual(await runner.snapshot(project), third)
  const before = await runner.snapshot(project)
  await fs.mkdir(join(project, '.wsa'))
  await fs.writeFile(join(project, '.wsa', 'board.md'), 'note')
  assert.equal(await runner.snapshot(project), before)
}))

test('a cut diff is marked whatever its characters weigh, and never ends in half a character', async () => fixture(async (root, runner) => {
  await fs.writeFile(join(root, 'file.txt'), 'ế'.repeat(180_000) + '\nEND\n')
  await fs.writeFile(join(root, 'new.txt'), 'ế'.repeat(180_000) + '\nEND\n')
  for (const path of ['file.txt', 'new.txt']) {
    const whole = await runner.fileDiff(root, {}, path)
    assert.match(whole.patch, /END/)
    assert.equal(whole.truncated, undefined)
  }
  const long = ('ế'.repeat(99) + '\n').repeat(6_000)
  await fs.writeFile(join(root, 'file.txt'), long)
  await fs.writeFile(join(root, 'new.txt'), long)
  for (const path of ['file.txt', 'new.txt']) {
    const cut = await runner.fileDiff(root, {}, path)
    assert.equal(cut.truncated, true)
    assert.match(cut.patch, /ế{99}$/)
    assert.doesNotMatch(cut.patch, /\ufffd/)
  }
}))

test('a file name with pattern characters means that file; a real pattern still matches', async () => fixture(async (root, runner) => {
  for (const name of ['x[1].md', 'x1.md', 'gone[1].md', 'gone1.md']) await fs.writeFile(join(root, name), 'one\n')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'names')
  for (const name of ['x[1].md', 'x1.md', 'gone1.md']) await fs.writeFile(join(root, name), 'two\n')
  await fs.rm(join(root, 'gone[1].md'))
  const paths = async (...files: string[]): Promise<string[]> => (await runner.changes(root, { files })).files.map((file) => file.path)
  assert.deepEqual(await paths('x[1].md'), ['x[1].md'])
  assert.deepEqual(await paths('gone[1].md'), ['gone[1].md'])
  assert.deepEqual(await paths('x*.md'), ['x1.md', 'x[1].md'])
  assert.doesNotMatch((await runner.rootDiff(root, ['x[1].md']))!, /x1\.md/)
}))

test('missing Git, commits, folders and checkouts are named instead of shown as an empty diff', async () => {
  await fixture(async (root, runner) => {
    const clean = await runner.changes(root)
    assert.deepEqual([clean.source, clean.missing, clean.files, clean.omitted], ['workspace', undefined, [], 0])
    await fs.writeFile(join(root, 'value.txt'), 'edited\n')
    await fs.writeFile(join(root, 'other.txt'), 'teammate\n')
    assert.deepEqual((await runner.changes(root, { files: ['value.txt'] })).files.map((f) => f.path), ['value.txt'])
    // A scope outside the workspace matches nothing; it never widens to the whole folder.
    assert.deepEqual((await runner.changes(root, { files: ['../outside'] })).files, [])
    await assert.rejects(runner.fileDiff(root, { files: ['value.txt'] }, 'other.txt'), /no longer part/)
    assert.equal((await runner.changes(join(root, 'absent'))).missing, 'no-folder')

    const empty = join(root, 'empty')
    await fs.mkdir(empty)
    await git(empty, 'init', '-q')
    assert.equal((await runner.changes(empty)).missing, 'no-commit')

    await fs.writeFile(join(root, 'value.txt'), 'original\n')
    await fs.rm(join(root, 'other.txt'))
    await fs.rm(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    const worktree = await runner.prepare(root, 'finished')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'finished work\n')
    const revision = (await runner.changes(root, { worktree })).revision!
    const result = await runner.merge(root, worktree, 'Finish', revision, [])
    const merged = await runner.changes(root, { worktree: { ...worktree, ...result } })
    assert.equal(merged.source, 'branch')
    assert.equal(merged.revision, undefined)
    assert.deepEqual(merged.files, [{ path: 'value.txt', status: 'modified', added: 1, removed: 1, version: result.taskCommit }])
    assert.match((await runner.fileDiff(root, { worktree: { ...worktree, ...result } }, 'value.txt')).patch, /\+finished work/)

    await git(root, 'worktree', 'remove', '--force', worktree.path)
    assert.equal((await runner.changes(root, { worktree })).source, 'branch')
    await git(root, 'branch', '-D', worktree.branch)
    assert.equal((await runner.changes(root, { worktree })).missing, 'no-branch')
    assert.deepEqual((await runner.changes(root, { worktree: { ...worktree, ...result } })).files, merged.files)
  })
  const plain = await fs.mkdtemp(join(tmpdir(), 'wsa task tests '))
  try {
    await fs.writeFile(join(plain, 'a.txt'), 'a')
    const runner = new TaskRunner()
    const before = await runner.changes(plain)
    assert.equal(before.missing, 'no-git')
    await fs.writeFile(join(plain, 'a.txt'), 'b')
    // Without Git the fingerprint still shows that earlier evidence is out of date.
    assert.notEqual((await runner.changes(plain)).revision, before.revision)
  } finally { await fs.rm(plain, { recursive: true, force: true }) }
})

test('work added to a task branch after its merge is never shown as reviewed', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'moved')
  await fs.writeFile(join(worktree.path, 'value.txt'), 'reviewed\n')
  // Another commit on main makes this a real merge commit instead of a fast-forward.
  await fs.writeFile(join(root, 'other.txt'), 'main\n')
  await git(root, 'add', '.')
  await git(root, 'commit', '-m', 'main moves')
  const result = await runner.merge(root, worktree, 'Moved', (await runner.changes(root, { worktree })).revision!, [])
  assert.notEqual(result.taskCommit, result.mergedCommit)
  const names = async (extra: object): Promise<string[]> => (await runner.changes(root, { worktree: { ...worktree, ...extra } })).files.map((file) => file.path)
  // Records from before taskCommit existed can use the branch while it still points into the merge.
  assert.deepEqual(await names({ mergedCommit: result.mergedCommit }), ['value.txt'])
  await fs.writeFile(join(worktree.path, 'extra.txt'), 'unchecked\n')
  await git(worktree.path, 'add', '.')
  await git(worktree.path, 'commit', '-m', 'later')
  assert.deepEqual(await names(result), ['value.txt'])
  assert.equal((await runner.changes(root, { worktree: { ...worktree, mergedCommit: result.mergedCommit } })).missing, 'no-branch')
}))

test('a diff read after an edit does not pass for the listed version', async () => fixture(async (root, runner) => {
  await fs.writeFile(join(root, 'value.txt'), 'first\n')
  await fs.writeFile(join(root, 'new.txt'), 'first\n')
  const { files } = await runner.changes(root)
  for (const file of files) {
    assert.equal((await runner.fileDiff(root, {}, file.path)).version, file.version)
    await fs.writeFile(join(root, file.path), 'second\n')
    const later = await runner.fileDiff(root, {}, file.path)
    assert.match(later.patch, /\+second/)
    assert.notEqual(later.version, file.version)
    await fs.writeFile(join(root, file.path), 'first\n')
    assert.equal((await runner.fileDiff(root, {}, file.path)).version, file.version)
  }
}))

test('a file only taken out of the index is an edit, because merging adds it again', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'uncached')
  await fs.writeFile(join(worktree.path, 'value.txt'), 'edited\n')
  await git(worktree.path, 'rm', '--cached', '-q', 'value.txt')
  const index = await git(worktree.path, 'ls-files')
  const set = await runner.changes(root, { worktree })
  assert.deepEqual(set.files.map(({ path, status, added, removed }) => [path, status, added, removed]), [['value.txt', 'modified', 1, 1]])
  assert.match((await runner.fileDiff(root, { worktree }, 'value.txt')).patch, /-original\n\+edited/)
  assert.equal(await git(worktree.path, 'ls-files'), index)
  await runner.merge(root, worktree, 'Uncached', set.revision!, [])
  assert.equal(await fs.readFile(join(root, 'value.txt'), 'utf8'), 'edited\n')
}))

test('in a task checkout every file that would be merged belongs to its fingerprint', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'notes')
  await fs.writeFile(join(worktree.path, 'value.txt'), 'edited\n')
  const checked = await runner.verify(worktree.path, ['echo ok'])
  await fs.mkdir(join(worktree.path, '.wsa'))
  await fs.writeFile(join(worktree.path, '.wsa', 'extra.txt'), 'unchecked')
  assert.notEqual((await runner.changes(root, { worktree })).revision, checked.revision)
  await assert.rejects(runner.merge(root, worktree, 'Notes', checked.revision!, ['echo ok']), /Files changed after your review/)
}))

test('an edit right after the last comparison leaves the saved results outdated', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'race')
  const snapshot = runner.snapshot.bind(runner)
  let calls = 0
  runner.snapshot = async (...args) => {
    const value = await snapshot(...args)
    if (++calls === 2) await fs.writeFile(join(worktree.path, 'value.txt'), 'unchecked\n')
    return value
  }
  const checked = await runner.verify(worktree.path, ['echo ok'])
  runner.snapshot = snapshot
  assert.equal(checked.status, 'passed')
  assert.notEqual((await runner.changes(root, { worktree })).revision, checked.revision)
  await assert.rejects(runner.merge(root, worktree, 'Race', checked.revision!, ['echo ok']), /Files changed after your review/)
}))

test('a nested repository counts by its commit and its own edits', async () => fixture(async (root, runner) => {
  const library = await fs.mkdtemp(join(tmpdir(), 'wsa task library '))
  try {
    const commit = async (text: string): Promise<string> => {
      await fs.writeFile(join(library, 'lib.txt'), text)
      await git(library, 'add', '.')
      await git(library, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', text)
      return git(library, 'rev-parse', 'HEAD')
    }
    await git(library, 'init', '-q', '-b', 'main')
    const [a, b, c] = [await commit('a'), await commit('b'), await commit('c')]
    await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'module')
    await git(join(root, 'module'), 'checkout', '-q', a)
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'module')
    const worktree = await runner.prepare(root, 'module')
    await git(worktree.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
    const module = join(worktree.path, 'module')
    await git(module, 'checkout', '-q', b)
    const checked = await runner.verify(worktree.path, ['echo ok'])
    await git(module, 'checkout', '-q', c)
    await assert.rejects(runner.merge(root, worktree, 'Module', checked.revision!, ['echo ok']), /Files changed after your review/)
    await git(module, 'checkout', '-q', b)
    assert.equal((await runner.changes(root, { worktree })).revision, checked.revision)
    await fs.writeFile(join(module, 'lib.txt'), 'dirty')
    const dirty = await runner.changes(root, { worktree })
    assert.notEqual(dirty.revision, checked.revision)
    await assert.rejects(runner.merge(root, worktree, 'Module', dirty.revision!, []), /repository of its own with uncommitted changes/)
  } finally { await fs.rm(library, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}))

test('an edit of a large file counts even when its size and modification time are put back', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'large')
  const path = join(worktree.path, 'large.txt')
  const time = new Date('2026-01-01T00:00:00Z')
  const write = async (first: string): Promise<void> => {
    await fs.writeFile(path, `${first}\n${'x'.repeat(2 * 1024 * 1024)}`)
    await fs.utimes(path, time, time)
  }
  await write('A')
  const checked = await runner.verify(worktree.path, ['echo ok'])
  const { version } = await runner.fileDiff(root, { worktree }, 'large.txt')
  assert.equal(checked.revision, await runner.snapshot(worktree.path))
  await write('B')
  assert.notEqual((await runner.changes(root, { worktree })).revision, checked.revision)
  assert.notEqual((await runner.fileDiff(root, { worktree }, 'large.txt')).version, version)
  await assert.rejects(runner.merge(root, worktree, 'Large', checked.revision!, ['echo ok']), /Files changed after your review/)
  // The same content is the same version again, whatever the clock says.
  await write('A')
  assert.equal(await runner.snapshot(worktree.path), checked.revision)
}))

test('a file edited and put back while it is read never gets the other version', async () => fixture(async (root, runner) => {
  const path = join(root, 'value.txt')
  await fs.writeFile(path, 'A\n')
  const listed = (await runner.changes(root)).files[0].version
  const inner = runner as unknown as { version(path: string): Promise<string> }
  const version = inner.version.bind(runner)
  await fs.writeFile(path, 'B\n')
  let calls = 0
  inner.version = async (file) => {
    if (++calls === 1) await fs.writeFile(path, 'A\n')
    return version(file)
  }
  const diff = await runner.fileDiff(root, {}, 'value.txt')
  assert.equal(calls, 2)
  assert.match(diff.patch, /\+A/)
  assert.equal(diff.version, listed)
  inner.version = async (file) => { await fs.writeFile(path, `${++calls}\n`); return version(file) }
  await assert.rejects(runner.fileDiff(root, {}, 'value.txt'), /changed while it was being read/)
}))

test('a file that is away while the names are read is not left out silently', async () => fixture(async (root, runner) => {
  const worktree = await runner.prepare(root, 'away')
  const late = join(worktree.path, 'late.txt')
  const aside = join(root, 'late.txt')
  await fs.writeFile(join(worktree.path, 'value.txt'), 'edited\n')
  await fs.writeFile(late, 'late\n')
  const inner = runner as unknown as { fingerprint(cwd: string): Promise<{ revision: string }>; untracked(...args: unknown[]): Promise<string[]> }
  const { fingerprint, untracked } = { fingerprint: inner.fingerprint.bind(runner), untracked: inner.untracked.bind(runner) }
  const names = async (): Promise<string[]> => (await runner.changes(root, { worktree })).files.map((file) => file.path)
  // Away before the first fingerprint, back before the second.
  let calls = 0
  await fs.rename(late, aside)
  inner.fingerprint = async (cwd) => {
    if (++calls === 2) await fs.rename(aside, late)
    return fingerprint(cwd)
  }
  assert.deepEqual(await names(), ['late.txt', 'value.txt'])
  // Away only while the names are read: both fingerprints see it, with the same content.
  inner.fingerprint = fingerprint
  calls = 0
  inner.untracked = async (...args) => {
    if (++calls > 1) return untracked(...args)
    await fs.rename(late, aside)
    const found = await untracked(...args)
    await fs.rename(aside, late)
    return found
  }
  assert.deepEqual(await names(), ['late.txt', 'value.txt'])
  assert.equal(calls, 2)
}))

test('checks limited to files notice edits in names with pattern characters and in files a pattern matches', async () => fixture(async (root, runner) => {
  await fs.mkdir(join(root, 'src'))
  for (const name of ['x[1].md', 'src/part-a.ts', 'other.md']) await fs.writeFile(join(root, name), 'checked\n')
  const during = async (scope: string, file: string): Promise<string | undefined> => {
    const inner = runner as unknown as { runCheck(): Promise<unknown> }
    inner.runCheck = async () => {
      await fs.appendFile(join(root, file), 'edited\n')
      return { command: 'check', output: '', exitCode: 0, durationMs: 1 }
    }
    return (await runner.verify(root, ['check'], undefined, '', [scope])).status
  }
  assert.equal(await during('x[1].md', 'x[1].md'), 'failed')
  assert.equal(await during('src/part-*.ts', 'src/part-a.ts'), 'failed')
  assert.equal(await during('src/part-*.ts', 'src/new.ts'), 'passed')
  assert.equal(await during('x[1].md', 'other.md'), 'passed')
  await fs.mkdir(join(root, 'src', '.internal'))
  await fs.writeFile(join(root, 'src', '.internal', 'demo.ts'), 'checked\n')
  for (const scope of ['src/**/*.ts', 'src']) assert.equal(await during(scope, 'src/.internal/demo.ts'), 'failed', scope)
}))

test('a commit made while the list is read is never compared with the commit before it', async () => fixture(async (root, runner) => {
  const path = join(root, 'value.txt')
  await fs.writeFile(path, 'staged\n')
  await git(root, 'add', '.')
  await fs.writeFile(path, 'original\n')
  const inner = runner as unknown as { changeRange(...args: unknown[]): Promise<unknown> }
  const changeRange = inner.changeRange.bind(runner)
  let calls = 0
  inner.changeRange = async (...args) => {
    const range = await changeRange(...args)
    if (++calls === 1) await git(root, 'commit', '-q', '-m', 'Staged version')
    return range
  }
  const set = await runner.changes(root)
  assert.equal(calls, 2)
  assert.equal(set.base, await git(root, 'rev-parse', 'HEAD'))
  assert.deepEqual(set.files.map((file) => [file.path, file.status]), [['value.txt', 'modified']])
}))
