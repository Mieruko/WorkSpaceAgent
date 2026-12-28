import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { requireMergeTreeVersion, TaskRunner } from './task-runner'
import { fixture, git } from './task-runner.fixture'

const exec = promisify(execFile)

test('isolates dirty workspace, preserves cached base, previews new files and rejects forged paths', async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'value.txt'), 'local user edits\n')
    const a = await runner.prepare(root, 'task-a')
    const b = await runner.prepare(root, 'task-b')
    assert.notEqual(a.path, b.path)
    assert.equal(await fs.readFile(join(a.path, 'value.txt'), 'utf8'), 'original\n')
    assert.deepEqual(await runner.prepare(root, 'task-a', a), a)
    await fs.writeFile(join(a.path, 'new file.txt'), 'new content\n')
    const review = await runner.review(root, a)
    assert.match(review.diff, /new file.txt/)
    assert.match(review.diff, /new content/)
    await assert.rejects(runner.prepare(root, '../outside'), /Invalid task id/)
    await assert.rejects(runner.review(root, { ...a, path: root }), /Invalid task worktree path/)
    await assert.rejects(runner.merge(root, a, 'Change', review.revision, []), /local changes/)
    assert.equal(await fs.readFile(join(root, 'value.txt'), 'utf8'), 'local user edits\n')
  })
})

test('direct review previews scoped tracked and new files and tolerates projects without a Git base', async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'value.txt'), 'tracked change\n')
    await fs.writeFile(join(root, 'new.md'), 'new scoped content\n')
    await fs.writeFile(join(root, 'other.txt'), 'outside the scope\n')
    const diff = await runner.rootDiff(root, [join(root, 'value.txt'), '*.md', '../outside'])
    assert.match(diff!, /tracked change/)
    assert.match(diff!, /new scoped content/)
    assert.doesNotMatch(diff!, /outside the scope|other\.txt/)
    assert.equal(await runner.rootDiff(root, []), undefined)
    assert.equal(await runner.rootDiff(root, ['../outside']), undefined)
    const emptyRepo = join(root, 'empty')
    await fs.mkdir(emptyRepo)
    await git(emptyRepo, 'init', '-q')
    assert.equal(await runner.rootDiff(emptyRepo, ['value.txt']), undefined)
    assert.equal(await runner.rootDiff(join(root, '.git'), ['config']), undefined)
  })
})

test('commit hook changes cannot be merged under the previously inspected revision', async () => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'hook-change')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'inspected change\n')
    const revision = await runner.snapshot(worktree.path)
    const hook = join(root, '.git', 'hooks', 'pre-commit')
    await fs.writeFile(hook, '#!/bin/sh\nprintf "hook changed behaviour\\n" > value.txt\ngit add value.txt\n', { mode: 0o755 })
    const before = await git(root, 'rev-parse', 'HEAD')
    await assert.rejects(runner.merge(root, worktree, 'Hook test', revision, []), /commit hook or concurrent edit changed/)
    assert.equal(await git(root, 'rev-parse', 'HEAD'), before)
    assert.equal(await fs.readFile(join(root, 'value.txt'), 'utf8'), 'original\n')
    assert.equal(await fs.readFile(join(worktree.path, 'value.txt'), 'utf8'), 'hook changed behaviour\n')
  })
})

test('local swarm memory changes do not invalidate code evidence; product edits do', async () => {
  await fixture(async (root, runner) => {
    const revision = await runner.snapshot(root)
    await fs.mkdir(join(root, '.wsa', 'memory'), { recursive: true })
    await fs.writeFile(join(root, '.wsa', 'memory', 'board.md'), 'Lead decision and evidence\n')
    assert.equal(await runner.snapshot(root), revision)
    await fs.writeFile(join(root, 'value.txt'), 'real code change\n')
    assert.notEqual(await runner.snapshot(root), revision)
  })
})

test('review tolerates untracked files deleted before lstat and still reports other files', async (t) => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'vanishing-task')
    const disappearing = join(worktree.path, 'vanishing.txt')
    await fs.writeFile(disappearing, 'temporary\n')
    await fs.writeFile(join(worktree.path, 'retained.txt'), 'retained content\n')
    const lstat = fs.lstat
    const mock = t.mock.method(fs, 'lstat', async (path: Parameters<typeof fs.lstat>[0]) => {
      if (path === disappearing) await fs.unlink(disappearing)
      return lstat(path)
    })
    try {
      const review = await runner.review(root, worktree)
      assert.match(review.diff, /retained content/)
      assert.doesNotMatch(review.diff, /vanishing.txt/)
      assert.ok(review.revision)
    } finally { mock.mock.restore() }
  })
})

test('isolated dependents require shared prerequisite edits to be committed', async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'value.txt'), 'prerequisite edits\n')
    await assert.rejects(runner.prepare(root, 'dependent', undefined, 'Shared prerequisite'), {
      message: 'Commit the changes from Shared prerequisite before starting this task'
    })
    await assert.rejects(git(root, 'show-ref', '--verify', 'refs/heads/wsa/task-dependent'))
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'Prerequisite')
    const worktree = await runner.prepare(root, 'dependent', undefined, 'Shared prerequisite')
    assert.equal(await fs.readFile(join(worktree.path, 'value.txt'), 'utf8'), 'prerequisite edits\n')
    await fs.writeFile(join(root, 'untracked.txt'), 'more prerequisite work\n')
    await assert.rejects(runner.prepare(root, 'dependent', worktree, 'Shared prerequisite'), /Commit the changes from Shared prerequisite/)
  })
})

test('workspace snapshots detect edits after checks, including untracked files and new HEAD', async () => {
  await fixture(async (root, runner) => {
    const commands = [`node -e "console.log('ok')"`]
    const checked = await runner.verify(root, commands)
    assert.equal(checked.status, 'passed')
    assert.equal(await runner.snapshot(root), checked.revision)
    await fs.writeFile(join(root, 'value.txt'), 'later edits\n')
    assert.notEqual(await runner.snapshot(root), checked.revision)
    await fs.writeFile(join(root, 'value.txt'), 'original\n')
    assert.equal(await runner.snapshot(root), checked.revision)
    await fs.writeFile(join(root, 'untracked.txt'), 'later file\n')
    assert.notEqual(await runner.snapshot(root), checked.revision)
    await git(root, 'add', '.')
    const staged = await runner.snapshot(root)
    await git(root, 'commit', '-m', 'Later commit')
    assert.notEqual(await runner.snapshot(root), staged)
    const nonGit = join(root, '.git', 'plain-project')
    await fs.mkdir(nonGit)
    await fs.writeFile(join(nonGit, 'source.txt'), 'before\n')
    const plain = await runner.verify(nonGit, commands)
    assert.equal(plain.status, 'passed')
    assert.equal(await runner.snapshot(nonGit), plain.revision)
    await fs.writeFile(join(nonGit, 'source.txt'), 'after\n')
    assert.notEqual(await runner.snapshot(nonGit), plain.revision)
  })
})

test('folders without Git skip dependency folders; scoped checks ignore edits outside the task files', async () => {
  await fixture(async (root, runner) => {
    const plain = join(root, '.git', 'scoped-project')
    await fs.mkdir(join(plain, '.venv', 'lib'), { recursive: true })
    await fs.mkdir(join(plain, 'node_modules', 'dep'), { recursive: true })
    await fs.mkdir(join(plain, 'pkg'))
    await fs.writeFile(join(plain, 'pkg', 'ocr.py'), 'ocr\n')
    await fs.writeFile(join(plain, 'other.py'), 'other\n')
    const revision = await runner.snapshot(plain)
    await fs.writeFile(join(plain, '.venv', 'lib', 'site.py'), 'installed\n')
    await fs.writeFile(join(plain, 'node_modules', 'dep', 'index.js'), 'installed\n')
    assert.equal(await runner.snapshot(plain), revision)

    const scoped = await runner.snapshot(plain, ['pkg/'])
    await fs.writeFile(join(plain, 'other.py'), 'teammate edit\n')
    assert.equal(await runner.snapshot(plain, ['pkg/']), scoped)
    await fs.writeFile(join(plain, 'pkg', 'ocr.py'), 'changed\n')
    assert.notEqual(await runner.snapshot(plain, ['pkg/']), scoped)

    const touch = `node -e "require('fs').appendFileSync('other.py', 'x')"`
    const ok = await runner.verify(plain, [touch], undefined, '', ['pkg/ocr.py'])
    assert.equal(ok.status, 'passed')
    assert.equal(ok.revision, await runner.snapshot(plain))
    assert.equal((await runner.verify(plain, [touch])).error, 'Files changed during checks. Run checks again.')
  })
})

test('Windows task Git operations support long paths without changing config', { skip: process.platform !== 'win32' }, async () => {
  await fixture(async (root, runner) => {
    await git(root, 'config', 'core.longpaths', 'false')
    const relative = join(...Array.from({ length: 12 }, (_, i) => `nested-directory-${i}`), 'source.txt')
    const source = join(root, relative)
    assert.ok(source.length > 260)
    await fs.mkdir(join(source, '..'), { recursive: true })
    await fs.writeFile(source, 'long path\n')
    await git(root, '-c', 'core.longpaths=true', 'add', '.')
    await git(root, '-c', 'core.longpaths=true', 'commit', '-m', 'Long path fixture')
    const worktree = await runner.prepare(root, 'long-path-task')
    const file = join(worktree.path, relative)
    assert.equal(await fs.readFile(file, 'utf8'), 'long path\n')
    await fs.writeFile(file, 'task edit\n')
    const verified = await runner.verify(worktree.path, [])
    const review = await runner.review(root, worktree)
    assert.match(review.diff, /task edit/)
    assert.equal(review.revision, verified.revision)
    await runner.merge(root, worktree, 'Long path task', review.revision, [])
    assert.equal(await fs.readFile(source, 'utf8'), 'task edit\n')
    assert.equal(await git(root, 'config', 'core.longpaths'), 'false')
  })
})

test('checks record output and exit status; failed or changed checks cannot merge', async () => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'check-task')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'task edits\n')
    const commands = [`node -e "console.log('failed evidence'); process.exit(3)"`]
    const failed = await runner.verify(worktree.path, commands)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.results[0].exitCode, 3)
    assert.match(failed.results[0].output, /failed evidence/)
    const review = await runner.review(root, worktree)
    await assert.rejects(runner.merge(root, worktree, 'Change', review.revision, commands), /Checks failed|pass the current checks/)
    const passed = await runner.verify(worktree.path, [`node -e "console.log('ok')"`])
    assert.equal(passed.status, 'passed')
    await fs.writeFile(join(worktree.path, 'new.txt'), 'after checks\n')
    await assert.rejects(runner.merge(root, worktree, 'Change', review.revision, []), /Files changed after your review/)
    const changed = await runner.verify(worktree.path, [`node -e "require('fs').writeFileSync('value.txt', 'mutated')"`])
    assert.equal(changed.status, 'failed')
    assert.match(changed.error!, /Files changed during checks/)
  })
})

test('passes checks, commits all task edits, and merges without touching other worktrees', async () => {
  await fixture(async (root, runner) => {
    const a = await runner.prepare(root, 'merge-task')
    const b = await runner.prepare(root, 'other-task')
    await fs.writeFile(join(a.path, 'value.txt'), 'completed\n')
    await fs.writeFile(join(a.path, 'added.txt'), 'new\n')
    const commands = [`node -e "if(require('fs').readFileSync('value.txt','utf8') !== 'completed\\n') process.exit(1)"`]
    const verification = await runner.verify(a.path, commands)
    assert.equal(verification.status, 'passed')
    const review = await runner.review(root, a)
    assert.equal(review.revision, verification.revision)
    const { mergedCommit, taskCommit } = await runner.merge(root, a, 'quoted "title" with $literal', review.revision, commands)
    assert.equal(mergedCommit, await git(root, 'rev-parse', 'HEAD'))
    assert.equal(taskCommit, await git(a.path, 'rev-parse', 'HEAD'))
    assert.equal(await fs.readFile(join(root, 'value.txt'), 'utf8'), 'completed\n')
    assert.equal(await fs.readFile(join(root, 'added.txt'), 'utf8'), 'new\n')
    assert.equal(await fs.readFile(join(b.path, 'value.txt'), 'utf8'), 'original\n')
    assert.equal(await git(root, 'status', '--porcelain'), '')
  })
})

test('merge conflict preflight leaves the workspace clean and task branch recoverable', async () => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'conflict-task')
    await fs.writeFile(join(root, 'value.txt'), 'workspace version\n')
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'Upstream change')
    const before = await git(root, 'rev-parse', 'HEAD')
    const taskBefore = await git(worktree.path, 'rev-parse', 'HEAD')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'task version\n')
    const indexBefore = await git(worktree.path, 'diff', '--cached')
    const review = await runner.review(root, worktree)
    await assert.rejects(runner.merge(root, worktree, 'Conflicting task', review.revision, []), /No task commit was created\.[\s\S]*CONFLICT[\s\S]*value\.txt/)
    assert.equal(await git(root, 'rev-parse', 'HEAD'), before)
    assert.equal(await git(root, 'status', '--porcelain'), '')
    assert.equal(await git(worktree.path, 'rev-parse', 'HEAD'), taskBefore)
    assert.equal(await git(worktree.path, 'diff', '--cached'), indexBefore)
    assert.equal(await fs.readFile(join(worktree.path, 'value.txt'), 'utf8'), 'task version\n')
  })
})

test('failed merge hooks leave the workspace clean and the task commit available for retry', async () => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'hook-task')
    await fs.writeFile(join(root, 'upstream.txt'), 'upstream\n')
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'Upstream change')
    const before = await git(root, 'rev-parse', 'HEAD')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'task changes\n')
    const hook = join(root, '.git', 'hooks', 'pre-merge-commit')
    await fs.writeFile(hook, '#!/bin/sh\necho "Merge hook rejected" >&2\nexit 1\n', { mode: 0o755 })
    const review = await runner.review(root, worktree)
    await assert.rejects(runner.merge(root, worktree, 'Hook task', review.revision, []), /Merge failed[\s\S]*task commit remains on wsa\/task-hook-task[\s\S]*Merge hook rejected/)
    assert.equal(await git(root, 'rev-parse', 'HEAD'), before)
    assert.equal(await git(root, 'status', '--porcelain'), '')
    await assert.rejects(git(root, 'rev-parse', '--verify', 'MERGE_HEAD'))
    const taskHead = await git(worktree.path, 'rev-parse', 'HEAD')
    assert.equal(await git(root, 'rev-parse', worktree.branch), taskHead)
    assert.equal(await git(worktree.path, 'status', '--porcelain'), '')
    assert.equal(await fs.readFile(join(worktree.path, 'value.txt'), 'utf8'), 'task changes\n')
    await fs.unlink(hook)
    await git(root, 'config', 'merge.ff', 'only')
    const retry = await runner.review(root, worktree)
    await runner.merge(root, worktree, 'Hook task', retry.revision, [])
    assert.equal(await git(root, 'status', '--porcelain'), '')
    assert.equal(await git(root, 'rev-parse', 'HEAD^2'), taskHead)
  })
})

test('repository aliases support task worktrees while subdirectories and forged paths stay invalid', async () => {
  await fixture(async (root, runner) => {
    await fixture(async (other) => {
      const canonical = await fs.realpath(root)
      const alias = join(other, 'alias')
      await fs.symlink(canonical, alias, 'junction')
      assert.equal(await fs.realpath(alias), canonical)
      assert.equal((await runner.worktreeSupport(alias)).usable, true)
      const task = await runner.prepare(alias, 'alias')
      assert.deepEqual(await runner.prepare(canonical, 'alias', task), task)
      await runner.review(alias, task)
      await assert.rejects(runner.review(other, task), /different repository/)
      const subdir = join(alias, 'subdir')
      await fs.mkdir(subdir)
      await assert.rejects(runner.prepare(subdir, 'nested'), /repository root/)
      await assert.rejects(runner.review(subdir, task), /repository root/)
      const forged = join(other, 'forged')
      await fs.symlink(task.path, forged, 'junction')
      await assert.rejects(runner.review(alias, { ...task, path: forged }), /Invalid task worktree path/)
    })
  })
})

test('worktree defaults require a committed repository root and checked-out branch', async () => {
  await fixture(async (root, runner) => {
    assert.equal((await runner.worktreeSupport(root)).usable, true)
    const subdir = join(root, 'subdir')
    await fs.mkdir(subdir)
    assert.match((await runner.worktreeSupport(subdir)).reason!, /repository root/)
    await git(root, 'checkout', '--detach')
    assert.equal((await runner.worktreeSupport(root)).usable, false)
    await assert.rejects(runner.prepare(root, 'detached'), /checked-out branch/)
    const unborn = join(root, 'unborn')
    await fs.mkdir(unborn)
    await git(unborn, 'init')
    assert.equal((await runner.worktreeSupport(unborn)).usable, false)
    await assert.rejects(runner.prepare(unborn, 'unborn'), /at least one commit/)
    assert.equal((await runner.verify(unborn, [])).status, 'unconfigured')
    const nonGit = join(root, '.git', 'non-git-project')
    await fs.mkdir(nonGit)
    assert.equal((await runner.worktreeSupport(nonGit)).usable, false)
  })
})

test('prepare recovers an existing branch and preserves recorded base after removal', async () => {
  await fixture(async (root, runner) => {
    const worktree = await runner.prepare(root, 'recover')
    await fs.writeFile(join(worktree.path, 'value.txt'), 'retained commit\n')
    await git(worktree.path, 'add', '.')
    await git(worktree.path, 'commit', '-m', 'Task progress')
    const head = await git(worktree.path, 'rev-parse', 'HEAD')
    await git(root, 'worktree', 'remove', worktree.path)
    const recovered = await runner.prepare(root, 'recover', worktree)
    assert.deepEqual(recovered, worktree)
    assert.equal(await git(recovered.path, 'rev-parse', 'HEAD'), head)
    await git(root, 'worktree', 'remove', worktree.path)
    const rediscovered = await runner.prepare(root, 'recover')
    assert.equal(rediscovered.branch, worktree.branch)
    assert.equal(await git(rediscovered.path, 'rev-parse', 'HEAD'), head)
    // Simulate a checkout directory removed outside Git, leaving a stale registration.
    assert.equal(await fs.realpath(rediscovered.path), join(await fs.realpath(root), '.git', 'workspace-agent', 'worktrees', 'recover'))
    await fs.rm(rediscovered.path, { recursive: true, force: true })
    assert.deepEqual(await runner.prepare(root, 'recover', recovered), recovered)
    assert.equal(await git(recovered.path, 'rev-parse', 'HEAD'), head)
  })
})

for (const cancelAt of [1, 2]) {
  test('cancelled verification does not start a later snapshot or command after read ' + cancelAt, async () => {
    await fixture(async (root, runner) => {
      let reads = 0
      runner.snapshot = async () => {
        if (++reads === cancelAt) runner.cancelVerification(root, 'cancel')
        return 'revision'
      }
      const result = await runner.verify(root, ['node --version'], 10_000, 'cancel', ['value.txt'])
      assert.equal(result.error, 'Checks cancelled.')
      assert.equal(result.results.length, cancelAt - 1)
      assert.equal(reads, cancelAt)
      assert.equal(result.revision, undefined)
    })
  })
}

test('checks in a shared checkout queue by task and cancellation affects only its task', async () => {
  await fixture(async (root, runner) => {
    const a = runner.verify(root, [`node -e "setTimeout(()=>console.log('first'), 250)"`], 10_000, 'a')
    const b = runner.verify(root, [`node -e "console.log('second')"`], 10_000, 'b')
    const cancelled = runner.verify(root, [`node -e "console.log('must not run')"`], 10_000, 'cancelled')
    runner.cancelVerification(root, 'cancelled')
    const [first, second, stopped] = await Promise.all([a, b, cancelled])
    assert.equal(first.status, 'passed')
    assert.equal(second.status, 'passed')
    assert.ok(second.checkedAt! >= first.checkedAt!)
    assert.match(second.results[0].output, /second/)
    assert.equal(stopped.error, 'Checks cancelled.')
    assert.deepEqual(stopped.results, [])
  })
})

test('merge-tree version requirement has an actionable error', () => {
  for (const version of ['git version 2.37.9.windows.1', 'git version 1.9.5', 'unknown']) {
    assert.throws(() => requireMergeTreeVersion(version), /Git 2.38 or newer.*Update Git/)
  }
  requireMergeTreeVersion('git version 2.38.0')
  requireMergeTreeVersion('git version 3.0.0')
})

test('successful native stderr and npm commands remain successful checks', async () => {
  await fixture(async (root, runner) => {
    const result = await runner.verify(root, [`node -e "process.stderr.write('diagnostic'); process.exit(0)"`, 'npm --version'])
    assert.equal(result.status, 'passed')
    assert.match(result.results[0].output, /diagnostic/)
    assert.equal(result.results[1].exitCode, 0)
  })
})

test('Windows checks use UTF-8 and bypass execution policy for PowerShell scripts', { skip: process.platform !== 'win32' }, async () => {
  await fixture(async (root, runner) => {
    await fs.writeFile(join(root, 'check.ps1'), '\uFEFF[Console]::WriteLine("Tiếng Việt ✓")\n', 'utf8')
    const result = await runner.verify(root, [`[Console]::WriteLine('Tiếng Việt ✓')`, `& './check.ps1'`])
    assert.equal(result.status, 'passed')
    assert.equal(result.results[0].output.trim(), 'Tiếng Việt ✓')
    assert.equal(result.results[1].output.trim(), 'Tiếng Việt ✓')
  })
})

test('PowerShell 7 checks support chained commands and preserve their exit status', { skip: process.platform !== 'win32' }, async (t) => {
  try { await exec('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major']) }
  catch { t.skip('PowerShell 7 is not installed'); return }
  await fixture(async (root, runner) => {
    const result = await runner.verify(root, [`node -e "console.log('first')" && node -e "console.log('second')"`, `node -e "process.exit(3)" && node -e "console.log('must not run')"`])
    assert.equal(result.status, 'failed')
    assert.equal(result.results[0].exitCode, 0)
    assert.match(result.results[0].output, /first[\s\S]*second/)
    assert.equal(result.results[1].exitCode, 3)
    assert.doesNotMatch(result.results[1].output, /must not run/)
  }, 'pwsh.exe')
})

test('timeouts capture the failure even when a check has no process id', async (t) => {
  await fixture(async (root, runner) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    const mock = t.mock.method(childProcess, 'spawn', (() => {
      setTimeout(() => child.emit('close', 0), 50)
      return child
    }) as unknown as typeof childProcess.spawn)
    let result
    try { result = await runner.verify(root, ['slow check'], 10) }
    finally { mock.mock.restore() }
    assert.equal(result.status, 'failed')
    assert.equal(result.results[0].exitCode, null)
    assert.match(result.results[0].output, /timed out/)
    assert.ok(result.results[0].durationMs < 15_000)
  })
})
