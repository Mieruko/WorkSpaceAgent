import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { TaskRunner } from './task-runner'

const exec = promisify(execFile)
export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd, windowsHide: true })).stdout.trim()
}

/** A temporary repository with one commit, removed afterwards. */
export async function fixture(run: (root: string, runner: TaskRunner) => Promise<void>, windowsShell?: string): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa task tests '))
  const runner = new TaskRunner(windowsShell)
  try {
    await git(root, 'init', '-b', 'main')
    await git(root, 'config', 'user.name', 'Task Tests')
    await git(root, 'config', 'user.email', 'tasks@example.invalid')
    await git(root, 'config', 'commit.gpgsign', 'false')
    await git(root, 'config', 'core.autocrlf', 'false')
    await fs.writeFile(join(root, 'value.txt'), 'original\n')
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'Initial')
    await run(root, runner)
  } finally {
    runner.dispose()
    const target = resolve(root)
    assert.ok(target.startsWith(resolve(tmpdir()) + sep) && target.includes('wsa task tests '))
    await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
