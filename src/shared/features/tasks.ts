export interface TaskWorktree {
  path: string
  branch: string
  repositoryPath: string
  baseCommit: string
  baseBranch: string
  /** Commit of the base branch once the task was merged. */
  mergedCommit?: string
  /** Last commit of the task branch that was merged. The branch itself may move afterwards. */
  taskCommit?: string
}

export type MergeResult = Required<Pick<TaskWorktree, 'mergedCommit' | 'taskCommit'>>

export interface CheckResult {
  command: string
  exitCode: number | null
  output: string
  durationMs: number
}

export interface TaskVerification {
  status: 'running' | 'passed' | 'failed' | 'unconfigured'
  results: CheckResult[]
  revision?: string
  checkedAt?: number
  error?: string
}

/** Compact text diff for the Swarm Lead and reviewers. The review screen uses ChangeSet and FileDiff. */
export interface TaskReview {
  diff: string
  revision: string
}

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'type changed'

/** One changed file. Its text is loaded separately with fileDiff, so a long list never hides a file. */
export interface ChangedFile {
  path: string
  /** Previous path of a rename. */
  from?: string
  status: ChangeStatus
  /** Absent when lines cannot be counted: binary, or too large to read. */
  added?: number
  removed?: number
  binary?: boolean
  /** Reached through a link that leaves the project. Its contents are never read for review. */
  outside?: boolean
  /** Identifies the content the list was made from; FileDiff.version differs once the file has changed since. */
  version?: string
}

export interface ChangeRequest {
  worktree?: TaskWorktree
  /** Limits a shared folder to the task's files. Ignored for a worktree, which holds one task only. */
  files?: string[]
}

/**
 * Where the changes were read from:
 * worktree = the task's own checkout; workspace = uncommitted edits in the shared folder, teammates' included;
 * branch = commits on the task branch only, because its checkout is gone or already merged.
 */
export type ChangeSource = 'worktree' | 'workspace' | 'branch'

/** Why no change list exists. Never the same as "nothing changed". */
export type ChangesMissing = 'no-git' | 'no-commit' | 'no-folder' | 'no-branch'

export interface ChangeSet {
  source?: ChangeSource
  missing?: ChangesMissing
  /** Git commit the changes are compared with. */
  base?: string
  /** Git commit checked out where the changes were read. */
  head?: string
  /** Fingerprint of the files as they are now, committed or not. This is not a Git commit. */
  revision?: string
  files: ChangedFile[]
  /** Changed files left out of `files` because the list reached its limit. */
  omitted: number
}

export interface FileDiff {
  path: string
  /** Unified diff; empty for binary files and mode-only changes. */
  patch: string
  binary?: boolean
  outside?: boolean
  version?: string
  /** The patch stops early; open the file for the rest. */
  truncated?: boolean
}

export interface TasksApi {
  worktreeSupport: (workspacePath: string) => Promise<{ usable: boolean; reason?: string }>
  prepare: (workspacePath: string, taskId: string, existing?: TaskWorktree, sharedPrerequisite?: string) => Promise<TaskWorktree>
  snapshot: (cwd: string) => Promise<string>
  /** Every changed file with line counts. Rejects when the files change while they are read. */
  changes: (workspacePath: string, request: ChangeRequest) => Promise<ChangeSet>
  /** One file's diff. Rejects when that file is no longer part of the changes. */
  fileDiff: (workspacePath: string, request: ChangeRequest, path: string) => Promise<FileDiff>
  verify: (cwd: string, commands: string[], verificationId?: string) => Promise<TaskVerification>
  cancelVerification: (cwd: string, verificationId?: string) => Promise<void>
  merge: (workspacePath: string, worktree: TaskWorktree, title: string, revision: string, commands: string[]) => Promise<MergeResult>
}
