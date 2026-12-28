import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, promises as fs, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type { ChangedFile, ChangeRequest, ChangeSet, ChangeStatus, CheckResult, FileDiff, MergeResult, TaskReview, TaskVerification, TaskWorktree } from '../../shared/features/tasks'

const exec = promisify(execFile)
const MAX_OUTPUT = 64_000
/** Larger files are not read again while their size and times stay the same. */
const HASHED_FILE_BYTES = 2 * 1024 * 1024
/** One file's diff in the review screen, which loads files one at a time. */
const MAX_FILE_DIFF = 400_000
/** Enough bytes to hold more than MAX_FILE_DIFF characters of any text, so its length alone tells whether it was cut. */
const FILE_DIFF_BYTES = MAX_FILE_DIFF * 4
const MAX_CHANGED_FILES = 2_000
/** Dependency and cache folders a snapshot without Git skips (hidden folders are skipped as well). */
const SKIPPED_FOLDERS = new Set(['node_modules', '__pycache__', 'venv', 'site-packages'])

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    return (await exec('git', ['-c', 'core.quotepath=false', ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []), ...args], {
      cwd, env, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024
    })).stdout.trimEnd()
  } catch (error) {
    const e = error as Error & { stdout?: string; stderr?: string }
    throw new Error([e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join('\n') || e.message)
  }
}

/** Output of a Git command, stopped once `limit` bytes arrived instead of failing on a huge diff. */
async function gitStart(cwd: string, args: string[], limit: number, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    return (await exec('git', ['-c', 'core.quotepath=false', ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []), ...args], {
      cwd, env, windowsHide: true, timeout: 60_000, maxBuffer: limit
    })).stdout
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return e.stdout ?? ''
    throw new Error(e.stderr?.trim() || e.message)
  }
}

/** Resolve task paths within the working directory, including relative glob patterns. */
function scopePaths(cwd: string, scope: string[]): string[] {
  const paths = scope.map((entry) => relative(cwd, resolve(cwd, entry || '.')).replaceAll('\\', '/'))
  return [...new Set(paths.filter((p) => p !== '..' && !p.startsWith('../') && !isAbsolute(p)).map((p) => p || '.'))]
}

/** A name that exists, on disk or in the last commit, is meant literally, even with [ ] or * in it. */
const exists = async (cwd: string, path: string): Promise<boolean> =>
  await fs.lstat(join(cwd, path)).then(() => true, () => false) ||
  await git(cwd, ['cat-file', '-e', `HEAD:./${path}`]).then(() => true, () => false)

/** Git pathspecs for a task's files. */
async function pathspecs(cwd: string, scope: string[]): Promise<string[]> {
  return Promise.all(scopePaths(cwd, scope).map(async (path) =>
    `${/[*?[\\]/.test(path) && await exists(cwd, path) ? ':(literal)' : ''}./${path}`))
}

/** Tells which files sit behind a link that leaves `root`. Git for Windows walks into directory junctions. */
async function outsideOf(root: string): Promise<(path: string) => Promise<boolean>> {
  const top = await fs.realpath(root)
  const folders = new Map<string, Promise<boolean>>()
  const check = async (folder: string): Promise<boolean> => {
    const real = await fs.realpath(join(root, folder)).catch(() => null)
    // The folder of a deleted file is gone as well; there is nothing to read there.
    if (real === null) return false
    const path = relative(top, real)
    return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
  }
  return (path) => {
    const folder = dirname(path)
    const known = folders.get(folder) ?? check(folder)
    folders.set(folder, known)
    return known
  }
}

/** A submodule or another repository inside this one. Git only knows its commit, not the edits in it. */
const isRepository = (path: string): Promise<boolean> => fs.lstat(join(path, '.git')).then(() => true, () => false)

/** Task checkouts made by the app. Everything in them is merged, so nothing there is mere metadata. */
const isTaskCheckout = (cwd: string): boolean => /[\\/]workspace-agent[\\/]worktrees[\\/][^\\/]+$/.test(resolve(cwd))

const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=none']

/** Changes with every write, rename or replacement, also when the content or the modification time is put back. */
const stampOf = (stat: Stats | null): string => stat ? [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : ''
const lstat = (path: string): Promise<Stats | null> => fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
  throw error
})

/** Reads again when the files changed under the reader, a few times at most. */
async function settled<T>(read: () => Promise<T | undefined>, message: string): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await read()
    if (value !== undefined) return value
  }
  throw new Error(message)
}

interface Fingerprint {
  revision: string
  prefix: string
  /** Per file name from the repository root, the version of the content that went into `revision`. */
  versions: Map<string, string>
  /** Tells whether any of these files was touched since, even if its content is the same again. */
  stamp: string
}
interface ChangeRange { missing?: undefined; source: NonNullable<ChangeSet['source']>; cwd: string; base: string; tip?: string; paths: string[] }
interface Listing { found: ChangedFile[]; untracked: string[]; env?: NodeJS.ProcessEnv }

const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

// Git can expand a parent junction, symlink or Windows short name in --show-toplevel.
// Only resolve workspace aliases here. Registered task paths must still match exactly.
async function isRepositoryRoot(workspacePath: string, root: string): Promise<boolean> {
  return samePath(await fs.realpath(workspacePath), await fs.realpath(root))
}

export function requireMergeTreeVersion(version: string): void {
  const match = /git version (\d+)\.(\d+)/.exec(version)
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 38)) {
    throw new Error(`Commit & merge requires Git 2.38 or newer. Found ${version}. Update Git and retry.`)
  }
}

type LineCount = Pick<ChangedFile, 'added' | 'removed' | 'binary'>

const CHANGE_STATUS: Record<string, ChangeStatus> = { A: 'added', C: 'added', D: 'deleted', M: 'modified', R: 'renamed', T: 'type changed', U: 'modified' }

/** `git diff --name-status -z`: status, path, and for renames and copies the old path before the new one. */
function parseNameStatus(output: string): ChangedFile[] {
  const parts = output.split('\0')
  const files: ChangedFile[] = []
  for (let i = 0; i + 1 < parts.length;) {
    const letter = parts[i++][0]
    const from = letter === 'R' || letter === 'C' ? parts[i++] : undefined
    const path = parts[i++]
    if (path) files.push({ path, status: CHANGE_STATUS[letter] ?? 'modified', ...(letter === 'R' ? { from } : {}) })
  }
  return files
}

/** `git diff --numstat -z`: "added TAB removed TAB path", or an empty path followed by the old and new one. */
function parseNumstat(output: string): Map<string, LineCount> {
  const parts = output.split('\0')
  const counts = new Map<string, LineCount>()
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i])
    if (!match) continue
    const path = match[3] || parts[i += 2]
    counts.set(path, match[1] === '-' ? { binary: true } : { added: Number(match[1]), removed: Number(match[2]) })
  }
  return counts
}

async function readStart(path: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally { await handle.close() }
}

/** Counts an untracked file's lines the way Git would once it is added. */
async function countNewFile(path: string): Promise<LineCount> {
  const stat = await fs.lstat(path).catch(() => null)
  if (stat?.isSymbolicLink()) return { added: 1, removed: 0 }
  if (!stat?.isFile()) return {}
  if (stat.size > HASHED_FILE_BYTES) return (await readStart(path, 8000)).includes(0) ? { binary: true } : {}
  const content = await fs.readFile(path)
  if (content.subarray(0, 8000).includes(0)) return { binary: true }
  let lines = 0
  for (const byte of content) if (byte === 10) lines++
  return { added: lines + (content.length && content[content.length - 1] !== 10 ? 1 : 0), removed: 0 }
}

/** Cuts long text after a whole line. */
function clipLines(text: string): string {
  if (text.length <= MAX_FILE_DIFF) return text
  const end = text.lastIndexOf('\n', MAX_FILE_DIFF)
  return text.slice(0, end > 0 ? end : MAX_FILE_DIFF)
}

function newFilePatch(path: string, text: string): string {
  const lines = text ? text.replace(/\n$/, '').split('\n') : []
  return `--- /dev/null\n+++ b/${path}\n${lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}` : ''}`
}

/** Git operations use argv, never shell interpolation of paths, titles or branch names. */
export class TaskRunner {
  private checks = new Map<string, { cwd: string; controller: AbortController }>()
  private checkoutQueues = new Map<string, Promise<void>>()
  private verified = new Map<string, { commands: string[]; result: TaskVerification }>()
  private preparing = new Map<string, Promise<TaskWorktree>>()
  private merging = new Set<string>()
  private digests = new Map<string, { stamp: string; digest: string }>()

  constructor(private readonly windowsShell = 'powershell.exe') {}

  async worktreeSupport(workspacePath: string): Promise<{ usable: boolean; reason?: string }> {
    try {
      const root = await git(workspacePath, ['rev-parse', '--show-toplevel'])
      if (!(await isRepositoryRoot(workspacePath, root))) return { usable: false, reason: 'Open the Git repository root as the workspace to use task worktrees.' }
      await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
      await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      return { usable: true }
    } catch {
      return { usable: false, reason: 'Task worktrees require Git, a repository with at least one commit, and a checked-out branch. Initialize and commit the project or check out a branch, then retry.' }
    }
  }

  prepare(workspacePath: string, taskId: string, existing?: TaskWorktree, sharedPrerequisite?: string): Promise<TaskWorktree> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(taskId)) return Promise.reject(new Error('Invalid task id.'))
    const key = `${resolve(workspacePath)}:${taskId}`
    const inFlight = this.preparing.get(key)
    if (inFlight) return inFlight
    const pending = (existing ? this.validate(workspacePath, existing, true).then(() => {
      if (existing.branch !== `wsa/task-${taskId}`) throw new Error('This worktree belongs to a different task.')
      if (existing.mergedCommit) throw new Error('This task was already merged. Create a new task for further changes.')
      return this.createWorktree(workspacePath, taskId, existing, sharedPrerequisite)
    }) : this.createWorktree(workspacePath, taskId, undefined, sharedPrerequisite)).finally(() => this.preparing.delete(key))
    this.preparing.set(key, pending)
    return pending
  }

  private async createWorktree(workspacePath: string, taskId: string, existing?: TaskWorktree, sharedPrerequisite?: string): Promise<TaskWorktree> {
    const support = await this.worktreeSupport(workspacePath)
    if (!support.usable) throw new Error(support.reason)
    const repositoryPath = await git(workspacePath, ['rev-parse', '--show-toplevel'])
    if (!(await isRepositoryRoot(workspacePath, repositoryPath))) throw new Error('Open the repository root as the workspace to use task worktrees.')
    if (sharedPrerequisite !== undefined && await git(repositoryPath, ['status', '--porcelain'])) {
      throw new Error(`Commit the changes from ${sharedPrerequisite} before starting this task`)
    }
    const baseBranch = await git(repositoryPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const commonDir = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const path = join(commonDir, 'workspace-agent', 'worktrees', taskId)
    const branch = `wsa/task-${taskId}`
    const listing = await git(repositoryPath, ['worktree', 'list', '--porcelain'])
    const entry = listing.split(/\r?\n\r?\n/).find((entry) => entry.split(/\r?\n/).includes(`branch refs/heads/${branch}`))
    if (entry && !entry.split(/\r?\n/).some((line) => line.startsWith('worktree ') && samePath(line.slice(9), path))) {
      throw new Error(`Task branch ${branch} is checked out elsewhere. Reattach it at ${path} and retry.`)
    }
    const branchExists = await git(repositoryPath, ['show-ref', '--verify', `refs/heads/${branch}`]).then(() => true, () => false)
    if (existing && !branchExists) throw new Error(`Task branch ${branch} is missing. Restore it before retrying.`)
    const baseCommit = existing?.baseCommit ?? (branchExists ? await git(repositoryPath, ['merge-base', 'HEAD', branch]) : await git(repositoryPath, ['rev-parse', 'HEAD']))
    const result = existing ?? { repositoryPath, path, branch, baseCommit, baseBranch }
    if (entry && await fs.access(path).then(() => true, () => false)) return result
    await fs.mkdir(dirname(path), { recursive: true })
    await git(repositoryPath, branchExists ? ['worktree', 'add', '--force', path, branch] : ['worktree', 'add', '-b', branch, path, baseCommit])
    return result
  }

  private async validate(workspacePath: string, worktree: TaskWorktree, allowMissing = false): Promise<void> {
    const root = await git(workspacePath, ['rev-parse', '--show-toplevel'])
    if (!(await isRepositoryRoot(workspacePath, root))) throw new Error('Open the repository root as the workspace to use task worktrees.')
    if (!samePath(root, worktree.repositoryPath)) throw new Error('This task belongs to a different repository.')
    if (!/^wsa\/task-[a-zA-Z0-9_-]{1,100}$/.test(worktree.branch)) throw new Error('Invalid task branch.')
    const commonDir = await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const expected = join(commonDir, 'workspace-agent', 'worktrees', worktree.branch.slice('wsa/task-'.length))
    if (!samePath(expected, worktree.path)) throw new Error('Invalid task worktree path.')
    const listing = await git(root, ['worktree', 'list', '--porcelain'])
    if (!allowMissing && !listing.split(/\r?\n\r?\n/).some((entry) => entry.split(/\r?\n/).includes(`branch refs/heads/${worktree.branch}`) &&
      entry.split(/\r?\n/).some((line) => line.startsWith('worktree ') && samePath(line.slice(9), worktree.path)))) {
      throw new Error('Task worktree is missing or its branch changed.')
    }
    if (!/^[0-9a-f]{40,64}$/.test(worktree.baseCommit)) throw new Error('Invalid task base commit.')
  }

  /**
   * Fingerprint of the code in `cwd`. `scope` (files or folders relative to cwd) limits it to those paths, so a
   * task sharing the workspace folder is not disturbed by teammates editing other files.
   */
  async snapshot(cwd: string, scope?: string[]): Promise<string> {
    return (await this.fingerprint(cwd, scope)).revision
  }

  /** Feeds what a path holds now to `update`. In a folder without Git, large files count by size and times only. */
  private async readEntry(path: string, update: (data: string | Buffer) => void, inGit: boolean): Promise<string> {
    const stat = await lstat(path)
    if (!stat) update('[deleted]')
    else if (stat.isSymbolicLink()) update(await fs.readlink(path))
    else if (stat.isFile() && stat.size > HASHED_FILE_BYTES) update(`[${inGit ? await this.digest(path, stat) : stampOf(stat)}]`)
    else if (stat.isFile()) {
      for await (const chunk of createReadStream(path)) update(chunk)
    } else if (stat.isDirectory() && await isRepository(path)) update(await this.snapshot(path))
    return stampOf(stat)
  }

  /** Content of a large file (model, media, archive) that a merge would bring in. */
  private async digest(path: string, stat: Stats): Promise<string> {
    const stamp = stampOf(stat)
    const known = this.digests.get(path)
    if (known?.stamp === stamp) return known.digest
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    const digest = hash.digest('hex')
    // Two edits within the clock's resolution share a stamp, and some file systems keep no change time: read those again.
    if (stat.ctimeMs > 0 && Date.now() - stat.ctimeMs > 2000 && stampOf(await lstat(path)) === stamp) {
      if (this.digests.size >= 1000) this.digests.clear()
      this.digests.set(path, { stamp, digest })
    }
    return digest
  }

  private async version(path: string): Promise<string> {
    const hash = createHash('sha256')
    await this.readEntry(path, (data) => hash.update(data), true)
    return hash.digest('hex')
  }

  private async fingerprint(cwd: string, scope?: string[]): Promise<Fingerprint> {
    // Include HEAD and staged/unstaged changes; untracked files are not included by git diff.
    const hash = createHash('sha256')
    const inside = !scope?.length && await git(cwd, ['rev-parse', '--is-inside-work-tree']).then((value) => value === 'true', () => false)
    const head = inside ? await git(cwd, ['rev-parse', 'HEAD']).catch(() => undefined) : undefined
    const files: string[] = []
    let base = cwd
    let prefix = ''
    if (head) {
      // Git names files from the repository root, which is not `cwd` when the project is a subfolder.
      prefix = await git(cwd, ['rev-parse', '--show-prefix'])
      if (prefix) base = await git(cwd, ['rev-parse', '--show-toplevel'])
      hash.update(head)
      hash.update(await git(cwd, ['diff', ...DIFF_OPTIONS, '--raw', '-z', 'HEAD', '--']))
      files.push(...(await git(cwd, ['diff', ...DIFF_OPTIONS, '--name-only', '-z', 'HEAD', '--'])).split('\0').filter(Boolean))
      files.push(...(await git(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'])).split('\0').filter(Boolean))
    } else {
      // Projects without a commit still need evidence that their checked files stayed unchanged. Hidden folders
      // (.venv, .git, caches) and dependency folders can hold gigabytes and are not the project's code.
      const walk = async (directory: string): Promise<void> => {
        const entries = await fs.readdir(join(cwd, directory), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
          throw error
        })
        for (const entry of entries) {
          if (entry.isDirectory() && (entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name))) continue
          const file = join(directory, entry.name)
          if (entry.isDirectory()) await walk(file)
          else files.push(file)
        }
      }
      if (!scope?.length) await walk('')
      for (const path of scopePaths(cwd, scope ?? [])) {
        const pattern = path.search(/[*?[{]/)
        if (pattern >= 0 && !await exists(cwd, path)) {
          // Every file that starts like the pattern counts: more than it matches, but never less.
          const start = path.slice(0, pattern)
          const from = files.length
          await walk(start.slice(0, start.lastIndexOf('/') + 1))
          files.push(...files.splice(from).filter((file) => file.replaceAll('\\', '/').startsWith(start)))
        } else if ((await lstat(join(cwd, path)))?.isDirectory()) await walk(path)
        else files.push(path)
      }
      // The walk leaves out hidden and dependency folders, but in a scope everything Git would list counts.
      const specs = await pathspecs(cwd, scope ?? [])
      const listed = specs.length ? await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...specs]).catch(() => '') : ''
      files.push(...listed.split('\0').filter(Boolean).map((file) => file.split('/').join(sep)))
    }
    const versions = new Map<string, string>()
    const stamps = createHash('sha256')
    const checkout = isTaskCheckout(cwd)
    for (const file of [...new Set(files)].sort()) {
      // Local swarm boards/logs are evidence metadata, not a product code revision.
      const name = file.replaceAll('\\', '/')
      if (!checkout && (name.startsWith('.wsa/') || (prefix && name.startsWith(`${prefix}.wsa/`)))) continue
      hash.update(file)
      const own = createHash('sha256')
      stamps.update(`${name}\0${await this.readEntry(join(base, file), (data) => { hash.update(data); own.update(data) }, !!head)}\0`)
      versions.set(name, own.digest('hex'))
    }
    return { revision: hash.digest('hex'), prefix, versions, stamp: stamps.digest('hex') }
  }

  async review(workspacePath: string, worktree: TaskWorktree): Promise<TaskReview> {
    await this.validate(workspacePath, worktree)
    return { diff: await this.diff(worktree.path, worktree.baseCommit, []), revision: await this.snapshot(worktree.path) }
  }

  /** Direct or shared-folder work can have a Git diff even without a task worktree. Only preview the named scope. */
  async rootDiff(root: string, files: string[]): Promise<string | undefined> {
    const paths = await pathspecs(root, files)
    if (!paths.length) return undefined
    const head = await git(root, ['rev-parse', '--is-inside-work-tree', '--verify', 'HEAD']).catch(() => '')
    if (!/^true\r?\n/.test(head)) return undefined
    return this.diff(root, 'HEAD', paths)
  }

  /**
   * Where a task's changes can be read now. A missing checkout, branch or repository is reported as such:
   * the caller must never show it as "no changes".
   */
  private async changeRange(workspacePath: string, request: ChangeRequest): Promise<{ missing: NonNullable<ChangeSet['missing']> } | ChangeRange> {
    const { worktree, files } = request
    if (!await fs.stat(workspacePath).then((stat) => stat.isDirectory(), () => false)) return { missing: 'no-folder' }
    if (await git(workspacePath, ['rev-parse', '--is-inside-work-tree']).catch(() => '') !== 'true') return { missing: 'no-git' }
    if (worktree) {
      await this.validate(workspacePath, worktree, true)
      const present = !worktree.mergedCommit && await fs.stat(worktree.path).then((stat) => stat.isDirectory(), () => false)
      if (present) {
        await this.validate(workspacePath, worktree)
        return { source: 'worktree', cwd: worktree.path, base: worktree.baseCommit, paths: [] }
      }
      const commit = (name: string): Promise<string> => git(workspacePath, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).catch(() => '')
      const { mergedCommit, taskCommit } = worktree
      let tip = taskCommit && /^[0-9a-f]{40,64}$/.test(taskCommit) ? await commit(taskCommit) : await commit(`refs/heads/${worktree.branch}`)
      // Tasks merged by older versions only name the branch. Later commits on it were never reviewed or merged.
      if (tip && !taskCommit && mergedCommit && !await git(workspacePath, ['merge-base', '--is-ancestor', tip, mergedCommit]).then(() => true, () => false)) tip = ''
      return tip ? { source: 'branch', cwd: workspacePath, base: worktree.baseCommit, tip, paths: [] } : { missing: 'no-branch' }
    }
    const base = await git(workspacePath, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')
    if (!base) return { missing: 'no-commit' }
    return { source: 'workspace', cwd: workspacePath, base, paths: files?.length ? await pathspecs(workspacePath, files) : ['.'] }
  }

  /** Lists the changed files of a range, with the index to use for reading their diffs. */
  private async withListing<T>({ source, cwd, base, tip, paths }: ChangeRange, use: (listing: Listing) => Promise<T>): Promise<T> {
    // A scope made only of paths outside the workspace must not widen to the whole folder.
    if (source === 'workspace' && !paths.length) return use({ found: [], untracked: [] })
    const read = async (env?: NodeJS.ProcessEnv): Promise<Listing> => ({
      found: parseNameStatus(await git(cwd, ['diff', '--name-status', ...DIFF_OPTIONS, '--find-renames', '--relative', '-z', base, ...(tip ? [tip] : []), '--', ...paths], env)),
      untracked: tip ? [] : await this.untracked(cwd, paths, env), env
    })
    const listing = await read()
    const removed = new Set(listing.found.map((file) => file.status === 'deleted' ? file.path : file.from))
    const kept = listing.untracked.filter((path) => removed.has(path))
    if (!kept.length) return use(listing)
    // `git rm --cached` leaves the file on disk, and merging adds it again: read it as an edit, not as a deletion
    // next to a new file. The user's own index stays untouched.
    const temporary = await fs.mkdtemp(join(tmpdir(), 'wsa-review-index-'))
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(temporary, 'index') }
      await fs.copyFile(resolve(cwd, await git(cwd, ['rev-parse', '--git-path', 'index'])), env.GIT_INDEX_FILE)
      for (let i = 0; i < kept.length; i += 100) await git(cwd, ['--literal-pathspecs', 'add', '--intent-to-add', '--', ...kept.slice(i, i + 100).map((path) => `./${path}`)], env)
      return await use(await read(env))
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  }

  changes(workspacePath: string, request: ChangeRequest = {}): Promise<ChangeSet> {
    return settled(() => this.readChanges(workspacePath, request), 'Files changed while the list was being read. Refresh to try again.')
  }

  /** `undefined` when files changed meanwhile, so the names, the counts and the fingerprint may not belong together. */
  private async readChanges(workspacePath: string, request: ChangeRequest): Promise<ChangeSet | undefined> {
    const range = await this.changeRange(workspacePath, request)
    if (range.missing) {
      // Checks in a folder without Git still have a fingerprint to compare with.
      const revision = range.missing === 'no-folder' || range.missing === 'no-branch' ? undefined : await this.snapshot(workspacePath)
      return { missing: range.missing, revision, files: [], omitted: 0 }
    }
    const { source, cwd, base, tip, paths } = range
    const now = tip ? undefined : await this.fingerprint(cwd)
    return this.withListing(range, async ({ found, untracked, env }) => {
      const outside = await outsideOf(cwd)
      const counts = found.length ? parseNumstat(await git(cwd, ['diff', '--numstat', ...DIFF_OPTIONS, '--find-renames', '--relative', '-z', base, ...(tip ? [tip] : []), '--', ...paths], env)) : new Map<string, LineCount>()
      const files: ChangedFile[] = []
      const add = async (file: ChangedFile, count: () => Promise<LineCount | undefined>): Promise<void> => {
        if (!tip && await outside(file.path)) files.push({ ...file, outside: true })
        else files.push({ ...file, ...await count(), version: tip ?? `${base}:${now!.versions.get(now!.prefix + file.path) ?? await this.version(join(cwd, file.path))}` })
      }
      for (const file of found.slice(0, MAX_CHANGED_FILES)) await add(file, async () => counts.get(file.path))
      for (const path of untracked.slice(0, Math.max(0, MAX_CHANGED_FILES - files.length))) await add({ path, status: 'added' }, () => countNewFile(join(cwd, path)))
      const head = tip ?? await git(cwd, ['rev-parse', 'HEAD'])
      const after = now && await this.fingerprint(cwd)
      if (now?.revision !== after?.revision || now?.stamp !== after?.stamp) return undefined
      // A commit just before the first fingerprint leaves the list compared with the commit before it.
      if (source === 'workspace' && head !== base) return undefined
      files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      return { source, base, head, revision: now?.revision, files, omitted: found.length + untracked.length - files.length }
    })
  }

  fileDiff(workspacePath: string, request: ChangeRequest, path: string): Promise<FileDiff> {
    return settled(() => this.readFileDiff(workspacePath, request, path), 'This file changed while it was being read. Refresh to try again.')
  }

  private async readFileDiff(workspacePath: string, request: ChangeRequest, path: string): Promise<FileDiff | undefined> {
    const range = await this.changeRange(workspacePath, request)
    if (range.missing) throw new Error('These changes are no longer available. Refresh the list.')
    const { cwd, base, tip } = range
    return this.withListing(range, async ({ found, untracked, env }) => {
      // Only paths from the change list are readable here; a renderer path is never opened directly.
      const file = found.find((item) => item.path === path)
      if (!file && !untracked.includes(path)) throw new Error('This file is no longer part of the changes. Refresh the list.')
      if (!tip && await (await outsideOf(cwd))(path)) return { path, patch: '', outside: true }
      const full = join(cwd, path)
      // The version must be the one of the shown lines, so the file may not be touched between reading the two.
      const before = tip ? '' : stampOf(await lstat(full))
      const read = async (diff: Omit<FileDiff, 'path' | 'version'>): Promise<FileDiff | undefined> => {
        if (tip) return { path, ...diff, version: tip }
        const version = `${base}:${await this.version(full)}`
        return stampOf(await lstat(full)) === before ? { path, ...diff, version } : undefined
      }
      if (file) {
        const patch = await gitStart(cwd, ['--literal-pathspecs', 'diff', ...DIFF_OPTIONS, '--find-renames', '--relative', base, ...(tip ? [tip] : []), '--',
          `./${path}`, ...(file.from ? [`./${file.from}`] : [])], FILE_DIFF_BYTES, env)
        const binary = /^Binary files .* differ$/m.test(patch.split('\n@@', 1)[0])
        return read({ patch: binary ? '' : clipLines(patch), binary: binary || undefined, truncated: patch.length > MAX_FILE_DIFF || undefined })
      }
      const stat = await fs.lstat(full)
      if (stat.isSymbolicLink()) return read({ patch: newFilePatch(path, await fs.readlink(full)) })
      // Git lists an untracked nested repository as one folder entry.
      if (!stat.isFile()) throw new Error('This entry is a folder or a nested repository. Open it to see its files.')
      const content = await readStart(full, FILE_DIFF_BYTES)
      if (content.includes(0)) return read({ patch: '', binary: true })
      const text = content.toString('utf8')
      return read({ patch: newFilePatch(path, clipLines(text)), truncated: text.length > MAX_FILE_DIFF || undefined })
    })
  }

  private async untracked(cwd: string, paths: string[], env?: NodeJS.ProcessEnv): Promise<string[]> {
    return (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths], env)).split('\0').filter(Boolean)
  }

  /** One text for the Lead and reviewers. Files behind a link that leaves the project are named, never read. */
  private async diff(cwd: string, base: string, files: string[]): Promise<string> {
    const outside = await outsideOf(cwd)
    const linked = new Set<string>()
    const kept: string[] = []
    for (const file of (await git(cwd, ['diff', ...DIFF_OPTIONS, '--name-only', '--no-renames', '--relative', '-z', base, '--', ...files])).split('\0').filter(Boolean)) {
      if (await outside(file)) linked.add(dirname(file))
    }
    const excluded = [...linked].map((folder) => `:(exclude,literal)${folder}`)
    for (const file of await this.untracked(cwd, files)) {
      if (await outside(file)) linked.add(dirname(file))
      else kept.push(file)
    }
    let diff = linked.size ? `Not shown, linked from outside the project: ${[...linked].slice(0, 20).join(', ')}\n\n` : ''
    diff += await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', base, '--', ...(excluded.length && !files.length ? ['.'] : files), ...excluded])
    for (const file of kept) {
      const stat = await lstat(join(cwd, file))
      if (!stat) continue
      const content = stat.isSymbolicLink() ? await fs.readlink(join(cwd, file)) :
        stat.size > MAX_OUTPUT ? '[File too large for preview]' : await fs.readFile(join(cwd, file), 'utf8')
      diff += `\n\ndiff --git a/${file} b/${file}\nnew file\n${content.includes('\0') ? '[Binary file]' : content.split('\n').map((line) => `+${line}`).join('\n')}`
      if (diff.length > MAX_OUTPUT) break
    }
    return diff.length > MAX_OUTPUT ? `${diff.slice(0, MAX_OUTPUT)}\n… preview truncated; open the checkout for the full diff.` : diff
  }

  cancelVerification(cwd: string, verificationId = ''): void {
    this.checks.get(`${resolve(cwd)}:${verificationId}`)?.controller.abort()
  }

  /** `scope`: only edits to these paths during the checks invalidate them (teammates may edit others meanwhile). */
  async verify(cwd: string, commands: string[], timeoutMs = 10 * 60_000, verificationId = '', scope?: string[]): Promise<TaskVerification> {
    if (!Array.isArray(commands) || commands.some((cmd) => typeof cmd !== 'string' || !cmd.trim()) || commands.length > 20) {
      throw new Error('Provide up to 20 non-empty check commands.')
    }
    const checkout = resolve(cwd)
    const key = `${checkout}:${verificationId}`
    if (this.checks.has(key)) throw new Error('Checks are already running for this task.')
    const controller = new AbortController()
    this.checks.set(key, { cwd: checkout, controller })
    const previous = this.checkoutQueues.get(checkout)
    let release!: () => void
    const turn = new Promise<void>((done) => { release = done })
    const tail = (previous ?? Promise.resolve()).then(() => turn)
    this.checkoutQueues.set(checkout, tail)
    const results: CheckResult[] = []
    const cancelled = (): TaskVerification => ({ status: 'failed', results, checkedAt: Date.now(), error: 'Checks cancelled.' })
    try {
      await previous
      if (controller.signal.aborted) return cancelled()
      this.verified.delete(checkout)
      const watched = (): Promise<string> => this.snapshot(cwd, scope)
      const before = await watched()
      if (controller.signal.aborted) return cancelled()
      for (const command of commands) {
        results.push(await this.runCheck(cwd, command, controller.signal, timeoutMs))
        if (controller.signal.aborted) return cancelled()
      }
      // Save the very fingerprint that was compared. An edit after it then shows as newer than these results.
      const after = await this.snapshot(cwd)
      if (controller.signal.aborted) return cancelled()
      const changed = before !== (scope?.length ? await watched() : after)
      if (controller.signal.aborted) return cancelled()
      const result: TaskVerification = {
        status: changed || results.some((r) => r.exitCode !== 0) ? 'failed' : commands.length ? 'passed' : 'unconfigured',
        results, revision: after, checkedAt: Date.now(),
        error: changed ? 'Files changed during checks. Run checks again.' : undefined
      }
      this.verified.set(checkout, { commands: [...commands], result })
      return result
    } finally {
      this.checks.delete(key)
      release()
      if (this.checkoutQueues.get(checkout) === tail) this.checkoutQueues.delete(checkout)
    }
  }

  private runCheck(cwd: string, command: string, signal: AbortSignal, timeoutMs: number): Promise<CheckResult> {
    return new Promise((done) => {
      const startedAt = Date.now()
      const win = process.platform === 'win32'
      const child = spawn(win ? this.windowsShell : '/bin/sh', win ?
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\ntry {\n${command}\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\n} catch {\n[Console]::Error.WriteLine($_.ToString())\nexit 1\n}`] : ['-c', command],
      { cwd, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      let stopped = false
      let finished = false
      const append = (data: Buffer | string): void => { output = (output + data.toString()).slice(-MAX_OUTPUT) }
      const stop = (): void => {
        if (stopped) return
        stopped = true
        append('\nCheck cancelled or timed out.\n')
        if (win && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
        else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') } }
      }
      const timer = setTimeout(stop, timeoutMs)
      signal.addEventListener('abort', stop, { once: true })
      const finish = (exitCode: number | null): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        done({ command, output, exitCode: stopped ? null : exitCode, durationMs: Date.now() - startedAt })
      }
      child.stdout.on('data', append)
      child.stderr.on('data', append)
      child.on('error', (error) => { append(error.message); finish(null) })
      child.on('close', finish)
      if (signal.aborted) stop()
    })
  }

  async merge(workspacePath: string, worktree: TaskWorktree, title: string, revision: string, commands: string[], isCurrent?: () => boolean): Promise<MergeResult> {
    const checkCurrent = (): void => {
      if (isCurrent && !isCurrent()) throw new Error('Integration cancelled.')
    }
    await this.validate(workspacePath, worktree)
    const root = resolve(worktree.repositoryPath)
    if (this.merging.has(root)) throw new Error('Another task is being merged. Try again shortly.')
    this.merging.add(root)
    try {
      if (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== worktree.baseBranch) {
        throw new Error(`Switch the workspace back to ${worktree.baseBranch} before merging.`)
      }
      if (await git(root, ['status', '--porcelain'])) throw new Error('The workspace has local changes. Commit or stash them before merging.')
      if ([...this.checks.values()].some((run) => samePath(run.cwd, worktree.path))) throw new Error('Checks are still running.')
      const currentRevision = await this.snapshot(worktree.path)
      if (revision !== currentRevision) throw new Error('Files changed after your review. Refresh the diff and run checks again.')
      const verified = this.verified.get(resolve(worktree.path))
      if (verified?.result.status === 'failed' && JSON.stringify(verified.commands) === JSON.stringify(commands)) throw new Error('Checks failed. Run them again before merging.')
      if (commands.length && (!verified || verified.result.status !== 'passed' || verified.result.revision !== currentRevision ||
        JSON.stringify(verified.commands) !== JSON.stringify(commands))) throw new Error('Run and pass the current checks before merging.')
      requireMergeTreeVersion(await git(root, ['--version']))
      const outside = await outsideOf(worktree.path)
      const changed = (await git(worktree.path, ['diff', '--name-only', ...DIFF_OPTIONS, '--no-renames', '-z', worktree.baseCommit, '--'])).split('\0').filter(Boolean)
      for (const file of [...changed, ...await this.untracked(worktree.path, [])]) {
        if (await outside(file)) {
          throw new Error(`${file} is reached through a link to a folder outside the project, so it could not be reviewed. Remove the link or add it to .gitignore, then run the checks again.`)
        }
        const nested = join(worktree.path, file)
        if (await isRepository(nested) && await git(nested, ['status', '--porcelain'])) {
          throw new Error(`${file} is a repository of its own with uncommitted changes, which a merge would leave behind. Commit them there, then run the checks again.`)
        }
      }
      // Build a candidate in a temporary index; a failed preflight leaves HEAD and the user's index intact.
      const temporary = await fs.mkdtemp(join(tmpdir(), 'wsa-merge-index-'))
      let inspectedTree: string
      try {
        const env = { ...process.env, GIT_INDEX_FILE: join(temporary, 'index') }
        checkCurrent()
        await git(worktree.path, ['read-tree', 'HEAD'], env)
        checkCurrent()
        await git(worktree.path, ['add', '--all', '--', '.'], env)
        checkCurrent()
        const tree = await git(worktree.path, ['write-tree'], env)
        inspectedTree = tree
        checkCurrent()
        const candidate = await git(worktree.path, ['commit-tree', tree, '-p', 'HEAD', '-m', `Task: ${title}`], env)
        checkCurrent()
        try { await git(root, ['merge-tree', '--write-tree', 'HEAD', candidate]) }
        catch (error) {
          throw new Error(`Merge preflight failed. Resolve the conflicting paths in the task checkout and review again. No task commit was created.\n${error instanceof Error ? error.message : String(error)}`)
        }
      } finally {
        await fs.rm(temporary, { recursive: true, force: true })
      }
      checkCurrent()
      if (await this.snapshot(worktree.path) !== revision) throw new Error('Files changed during merge preflight. Inspect and verify again.')
      if (await git(worktree.path, ['status', '--porcelain'])) {
        checkCurrent()
        await git(worktree.path, ['add', '--all', '--', '.'])
        checkCurrent()
        await git(worktree.path, ['commit', '-m', `Task: ${title}`])
      }
      checkCurrent()
      const taskHead = await git(worktree.path, ['rev-parse', 'HEAD'])
      if (await git(worktree.path, ['rev-parse', 'HEAD^{tree}']) !== inspectedTree || await git(worktree.path, ['status', '--porcelain'])) {
        throw new Error('A commit hook or concurrent edit changed the inspected code. Task commit is preserved; inspect and verify again before merging.')
      }
      // Detect conflicts without changing the user's checkout. Merge uses the inspected commit, not a moving branch ref.
      checkCurrent()
      try { await git(root, ['merge-tree', '--write-tree', 'HEAD', taskHead]) }
      catch (error) {
        throw new Error(`Merge preflight failed after committing (a commit hook may have changed files). The task commit remains on ${worktree.branch}; refresh the diff and resolve it before retrying.\n${error instanceof Error ? error.message : String(error)}`)
      }
      // Once Git starts, collect its result and finish any necessary cleanup even after Stop.
      checkCurrent()
      try { await git(root, ['merge', '--ff', '--no-edit', taskHead]) }
      catch (error) {
        let cleanup = ''
        if (await git(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).then(() => true, () => false)) {
          try { await git(root, ['merge', '--abort']) }
          catch (abortError) { cleanup = `\nCould not abort the merge. Resolve the workspace merge before retrying.\n${abortError instanceof Error ? abortError.message : String(abortError)}` }
        }
        throw new Error(`Merge failed. The task commit remains on ${worktree.branch}; fix the merge error and retry.\n${error instanceof Error ? error.message : String(error)}${cleanup}`)
      }
      return { mergedCommit: await git(root, ['rev-parse', 'HEAD']), taskCommit: taskHead }
    } finally {
      this.merging.delete(root)
    }
  }

  dispose(): void {
    for (const run of this.checks.values()) run.controller.abort()
  }
}

let shared: TaskRunner | undefined
/** tasks.ts installs its runner so swarm task mode shares its merge lock and check queues. */
export function setSharedTaskRunner(runner: TaskRunner): void {
  shared = runner
}
export function sharedTaskRunner(): TaskRunner | undefined {
  return shared
}
